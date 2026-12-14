// lib/generate.js — the generation layer: everything between "an OpenAI
// request body" and "a turn on the backend". Owns session orchestration
// (acpChat), per-request dimensions, the tool-emulation corrective retry,
// and the non-streaming completion assembly shared by routes and batches.
// Knows nothing about HTTP — routes adapt it to Fastify.

import crypto from "node:crypto";
import type { AcpUsage, ChatBody, Message } from "./types.ts";
import { servingFor } from "./acp.ts";
import { getSession, persistSessions, sessionKey } from "./sessions.ts";
import { runDevinPrint } from "./print.ts";
import { resolveModel } from "./catalog.ts";
import { effortToThought } from "./models.ts";
import { parseToolCalls, stripToolJson, toolsPreamble } from "./tools.ts";
import type { CancelHandle, ChunkHandler } from "./acp.ts";
import { applyPostHoc, deltaMessages, estimateTokens, flattenMessages } from "./convert.ts";
import { messagesToBlocks } from "./blocks.ts";
import { authRemedy, isAuthError } from "./cli.ts";
import { ACP_MODE, ACP_TOOLS_MODE, DEVIN_MODEL, PRIVACY_PREAMBLE, REDACT_TOKENS, TRANSPORT } from "./config.ts";
import { createStreamRedactor, redactText } from "./redact.ts";

/**
 * The core conversation driver: prompts the ACP session keyed by the
 * conversation, creating/restoring it as needed and serializing turns per
 * conversation. Resolves to { text, thought, usage } where usage carries
 * real token counts on the acp transport.
 *
 * Restore path: after a shim restart the CLI still has the session in its
 * daemon-backed store — reattach once via session/load; a genuinely gone
 * session falls through to a fresh one with the flattened transcript.
 *
 */
export interface GenerationDims {
  thought?: string | null;
  speed?: string | null;
}

export interface GenerationResult {
  text: string;
  thought: string;
  usage: AcpUsage | null;
  model?: string;
}

export async function acpChat(
  model: string,
  convKey: string,
  messages: Message[],
  onChunk?: ChunkHandler | null,
  mode: string = ACP_MODE,
  dims: GenerationDims = {},
  ctrl: CancelHandle | null = null,
  priming: Message[] = [],
): Promise<GenerationResult> {
  const thought = dims.thought ?? null;
  const speed = dims.speed ?? null;
  const key = sessionKey(model, thought, speed, mode, convKey);
  const s = getSession(key);
  const serving = await servingFor(model);
  const client = serving.client;
  s.client = client; // for closeSession on TTL expiry
  // Serialize prompts per conversation.
  const prev = s.busy ?? Promise.resolve();
  const job = prev.catch(() => {}).then(async () => {
    if (!s.sessionId) {
      s.sessionId = await client.newSession({ mode, baseModel: serving.base, thought, speed });
      persistSessions();
    } else if (s.restored) {
      // Shim restarted — the CLI still has the session; reattach once. When
      // it's genuinely gone (flushed store), fall through to a fresh one.
      s.restored = false;
      const ok = await client.loadSession(s.sessionId);
      if (!ok) {
        s.sessionId = await client.newSession({ mode, baseModel: serving.base, thought, speed });
        s.hasHistory = false;
        persistSessions();
      }
    }
    // ACP sessions keep context — send only the delta if the session already
    // has history, else the flattened transcript. The delta is everything
    // after the last assistant message: tool results (the client executed
    // the calls!) and new user input. Forwarding only the last USER message
    // silently dropped tool results and broke the multi-round tool loop.
    //
    // Priming messages (privacy/tools contracts) are shim-owned and belong
    // ONLY to fresh-session transcripts: the CLI retains them in context for
    // the conversation's life. Re-sending them inside a delta re-injects the
    // contract as the most recent content — observed hijacking reference
    // resolution in specialist harnesses ("summarize it" summarized the
    // preamble instead of the conversation). Clients that echo full history
    // never triggered this (the primed messages sit before the first
    // assistant message, naturally outside the delta); server-continuity
    // clients hit it every turn.
    const fresh = !s.hasHistory;
    const delta = fresh ? messages : deltaMessages(messages);
    const effective = fresh && priming.length ? [...priming, ...delta] : delta;
    const blocks = effective.length ? await messagesToBlocks(effective) : await messagesToBlocks(messages);
    // Output-side redaction — the hard disclosure control. Chunks pass
    // through stateful redactors (sensitive strings can straddle chunk
    // boundaries, so a tail is held back and flushed at turn end); the
    // accumulated text is therefore redacted by construction, in both
    // streaming and non-streaming paths, whatever the model decided to say.
    let redText = createStreamRedactor(REDACT_TOKENS);
    let redThought = createStreamRedactor(REDACT_TOKENS);
    let acc = "", thought_acc = "";
    const cb: ChunkHandler = (kind, t) => {
      const safe = (kind === "thought" ? redThought : redText).push(t);
      if (!safe) return;
      if (kind === "thought") thought_acc += safe; else acc += safe;
      onChunk?.(kind, safe);
    };
    const flushRedactors = () => {
      const tTail = redText.flush(), thTail = redThought.flush();
      if (tTail) { acc += tTail; onChunk?.("text", tTail); }
      if (thTail) { thought_acc += thTail; onChunk?.("thought", thTail); }
    };
    try {
      const r = await client.prompt(s.sessionId, blocks, cb, ctrl);
      flushRedactors();
      s.hasHistory = true;
      return { text: acc, thought: thought_acc, usage: r?.usage ?? null };
    } catch (e) {
      // Auth failure can't be fixed by recreating the session — kick the
      // login window and fail fast instead of a pointless replay.
      if (isAuthError(e)) throw new Error(authRemedy(e as Error));
      // Session may have died with a restarted acp process — recreate once.
      // Fresh again: priming must go back in front of the full transcript.
      s.sessionId = await client.newSession({ mode, baseModel: serving.base, thought, speed });
      s.hasHistory = false;
      persistSessions();
      acc = ""; thought_acc = "";
      redText = createStreamRedactor(REDACT_TOKENS);
      redThought = createStreamRedactor(REDACT_TOKENS);
      const r = await client.prompt(s.sessionId, await messagesToBlocks([...priming, ...messages]), cb, ctrl);
      flushRedactors();
      s.hasHistory = true;
      return { text: acc, thought: thought_acc, usage: r?.usage ?? null };
    }
  });
  s.busy = job;
  return job;
}

// Legacy `functions`/`function_call` params → normalize to tools/tool_choice.
export function normalizeLegacyTools(body: ChatBody): void {
  if (!body.tools?.length && body.functions?.length) {
    body.tools = body.functions.map((f) => ({ type: "function", function: f }));
  }
  if (body.tool_choice == null && body.function_call != null) {
    const fc = body.function_call;
    body.tool_choice = (typeof fc === "object" && fc) ? { type: "function", function: { name: fc.name } }
      : fc === "none" || fc === "auto" ? fc
      : { type: "function", function: { name: fc as string } };
  }
}

/**
 * Per-request generation dimensions beyond the model: OpenAI
 * reasoning_effort maps onto the CLI's thought levels; `thought_level` and
 * `speed` are shim extensions (accept the exact CLI values:
 * low/medium/high/xhigh/max and standard/ultrafast) for clients that want
 * them unmapped.
 */
export function generationDims(body: ChatBody): GenerationDims {
  const thought = body.thought_level ?? effortToThought(body.reasoning_effort) ?? null;
  const speed = ["standard", "ultrafast"].includes(body.speed ?? "") ? body.speed : null;
  return { thought, speed };
}

/**
 * One generation for a normalized request body: model resolution, tool/json
 * preambles, the turn itself, and — when the client declared tools — one
 * corrective retry if the reply has no usable call. The retry covers three
 * failure shapes, cheapest instruction for each:
 *   - no tool JSON at all (the model narrated),
 *   - malformed tool JSON (unparseable / wrong shape),
 *   - a call violating the request (hallucinated name, missing forced fn).
 * Exactly one retry is ever attempted — a model that won't comply twice
 * passes through what it gave, degraded but honest.
 */
export async function generateOne(body: ChatBody, onChunk?: ChunkHandler | null, convKeyOverride?: string, ctrl: CancelHandle | null = null): Promise<GenerationResult> {
  const resolved = await resolveModel(body.model);
  if (resolved.error) throw new Error(resolved.error);
  const model = resolved.model!;
  const convKey = convKeyOverride ?? body.user ?? body.__sessionHeader ?? crypto.randomUUID();
  const msgs = [...(body.messages ?? [])];
  // Two injection classes with different lifetimes:
  //  - PRIMING (privacy + tools contracts): session-level, immutable for the
  //    conversation (tool mode is keyed into the session). Injected only
  //    when the session is fresh — acpChat owns that decision.
  //  - TURN-LEVEL (json format instructions): per-request requirements that
  //    must ride with every delta or a mid-conversation format request
  //    would never reach the agent.
  const priming: Message[] = [];
  if (PRIVACY_PREAMBLE) priming.push({ role: "system", content: PRIVACY_PREAMBLE });
  if (body.tools?.length && body.tool_choice !== "none") {
    priming.push({ role: "system", content: toolsPreamble(body.tools, body.tool_choice) });
  }
  if (body.response_format?.type === "json_object") {
    msgs.unshift({ role: "system", content: "Respond with a single valid JSON object only. No prose, no markdown fences." });
  } else if (body.response_format?.type === "json_schema") {
    const js = body.response_format.json_schema ?? {};
    msgs.unshift({ role: "system", content: `Respond with a single JSON object that validates against this JSON Schema. No prose, no markdown fences.\nSchema: ${JSON.stringify(js.schema ?? js)}` });
  }
  // Privacy contract is priming[0]. It is a SOFT control: the permission
  // profile is the enforcement layer, this only steers voluntary disclosure.
  // Client-declared tools mean the client executes calls itself — switch the
  // session to the toolless persona so the agent emits tool_call JSON instead
  // of narrating and attempting the action with its own tools.
  const wantsClientTools = body.tools?.length && body.tool_choice !== "none";
  const mode = wantsClientTools ? ACP_TOOLS_MODE : ACP_MODE;
  const dims = generationDims(body);
  const r = TRANSPORT === "acp"
    ? await acpChat(model, convKey, msgs, onChunk, mode, dims, ctrl, priming)
    // print is stateless — every run is fresh, so priming always applies.
    : await runDevinPrint(flattenMessages([...priming, ...msgs]), model).then((text): GenerationResult => ({ text: redactText(text, REDACT_TOKENS), usage: null, thought: "" }));

  if (TRANSPORT === "acp" && wantsClientTools) {
    const parsed = parseToolCalls(r.text, body.tools);
    const forcedName = (typeof body.tool_choice === "object" && body.tool_choice) ? body.tool_choice.function?.name ?? null : null;
    const missingForced = forcedName && !(parsed?.calls ?? []).some((c) => c.function.name === forcedName);
    const declaredNames = (body.tools ?? []).filter((t) => t.type === "function").map((t) => t.function?.name).filter(Boolean);
    let retryMsg: string | null = null;
    const names = declaredNames.length ? ` Valid functions: ${declaredNames.join(", ")}.` : "";
    const choiceRequired = forcedName || body.tool_choice === "required";
    if (!parsed) {
      // In auto mode a plain-text answer is a legitimate outcome — retrying
      // would burn a full agent turn just to reconfirm it. Retry only when
      // a call was obligatory, or the reply carries evidence of a botched
      // attempt (the emulation key never appears in genuine prose answers).
      const botched = /"tool_calls?"/.test(r.text);
      if (choiceRequired) {
        retryMsg = `You did not emit a tool call, but the request requires one. Reply now with ONLY the JSON object {"tool_call": {"name": "<function_name>", "arguments": {…}}} and nothing else — no text before or after it.${names}`;
      } else if (botched) {
        retryMsg = `Your reply mentions tool_call JSON but none could be parsed. If you intended to call a function, reply now with ONLY the JSON object {"tool_call": {"name": "<function_name>", "arguments": {…}}} and nothing else.${names} If no action is needed, say so in one short sentence.`;
      }
    } else if (parsed.malformed || missingForced) {
      const problems = [...(parsed?.problems ?? [])];
      if (missingForced) problems.push(`the request requires calling "${forcedName}"`);
      retryMsg = `Your tool call was invalid: ${problems.join("; ")}. Reply now with ONLY the corrected JSON object {"tool_call": {"name": "<function_name>", "arguments": {…}}} and nothing else — no text before or after it.${names}`;
    }
    if (retryMsg) {
      // Observable: retry rate is the health metric of the emulation — it
      // costs a full extra agent turn, so first-attempt compliance matters.
      console.error(`[tools] corrective retry (${!parsed ? "no tool JSON in reply" : "invalid call"}): conv=${convKey.slice(0, 24)}`);
      const retry = await acpChat(model, convKey, [...msgs, { role: "assistant", content: r.text }, {
        role: "user",
        content: retryMsg,
      }], null, mode, dims, null, priming).catch(() => null);
      if (retry && parseToolCalls(retry.text, body.tools)?.calls?.length) {
        return { ...retry, model, thought: `${r.thought ?? ""}${retry.thought ?? ""}` };
      }
    }
  }
  return { ...r, model, thought: r.thought ?? "" };
}

/**
 * Assemble one chat-completion choice from generated text. Parallel tool
 * calls all surface (index-corrected); narration around the call JSON is
 * salvaged as message content per the OpenAI shape.
 */
export function buildChoice(text: string, body: ChatBody, index = 0, thought = "") {
  const parsed = body.tools?.length ? parseToolCalls(text, body.tools) : null;
  const calls = parsed?.calls?.length ? parsed.calls : null;
  const clean = calls ? stripToolJson(text) : applyPostHoc(text, body);
  return {
    index,
    message: {
      role: "assistant",
      content: clean || null,
      ...(calls ? { tool_calls: calls } : {}),
      ...(thought ? { reasoning_content: thought } : {}),
    },
    finish_reason: calls ? "tool_calls" : (body.max_tokens ?? body.max_completion_tokens) != null && clean.length >= ((body.max_tokens ?? body.max_completion_tokens)!) * 4 ? "length" : "stop",
  };
}

/**
 * Non-streaming core, shared by the chat route and the batch processor.
 * n>1 fans out onto independent sessions (each choice = one full agent run).
 */
export async function runChatCompletion(body: ChatBody) {
  normalizeLegacyTools(body);
  const n = Math.min(Math.max(body.n ?? 1, 1), 4);
  const baseKey = body.user ?? body.__sessionHeader ?? `anon:${crypto.randomUUID()}`;
  const results = await Promise.all(
    Array.from({ length: n }, (_, i) => generateOne(body, undefined, `${baseKey}#${i}`)),
  );
  const estPrompt = estimateTokens(JSON.stringify(body.messages));
  const choices = results.map((r, i) => buildChoice(r.text, body, i, r.thought));
  const promptToks = results.reduce((a, r) => a + (r.usage?.inputTokens ?? estPrompt), 0);
  const completionToks = results.reduce((a, r) => a + (r.usage?.outputTokens ?? estimateTokens(r.text)), 0);
  const cachedToks = results.reduce((a, r) => a + (r.usage?.cachedReadTokens ?? 0), 0);
  return {
    id: `chatcmpl-${crypto.randomBytes(12).toString("hex")}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: results[0]?.model ?? body.model ?? DEVIN_MODEL,
    choices,
    usage: {
      prompt_tokens: promptToks,
      completion_tokens: completionToks,
      total_tokens: promptToks + completionToks,
      ...(cachedToks ? { prompt_tokens_details: { cached_tokens: cachedToks } } : {}),
      ...(results.every((r) => !r.usage) ? { estimated: true } : {}),
    },
  };
}
