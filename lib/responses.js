// lib/responses.js — Responses-API normalization/assembly shared by the
// responses route and the batch processor. No HTTP knowledge: shapes in,
// shapes out (plus the bounded in-memory response store that
// previous_response_id chaining and background polling rely on).

import crypto from "node:crypto";
import { parseToolCalls, stripToolJson } from "./tools.js";
import { applyPostHoc, estimateTokens } from "./convert.js";
import { generateImage } from "./images.js";
import { DEVIN_MODEL } from "./config.js";

export const rid = (p) => `${p}_${crypto.randomBytes(12).toString("hex")}`;

// resp_id -> { convKey, response }, bounded FIFO — chaining + polling state.
export const respStore = new Map();
export function respStoreSet(id, convKey, response) {
  const prev = respStore.get(id);
  respStore.set(id, { convKey: convKey ?? prev?.convKey, response: response ?? prev?.response });
  if (respStore.size > 500) respStore.delete(respStore.keys().next().value);
}

/**
 * Responses `input` (string | item array) -> OpenAI chat messages. Supports
 * plain chat-style items, Responses `message` items (with image/file parts
 * mapped onto chat content parts), function_call/function_call_output pairs.
 * reasoning/web_search_call/etc. items carry no text — skipped.
 */
export function responsesInputToMessages(input) {
  if (typeof input === "string") return [{ role: "user", content: input }];
  const msgs = [];
  for (const it of input ?? []) {
    if (it.role && it.type === undefined) { // plain chat-style {role, content}
      msgs.push({ role: it.role, content: it.content });
      continue;
    }
    if (it.type === "message") {
      const parts = Array.isArray(it.content) ? it.content : [{ text: String(it.content) }];
      const content = parts.map((p) => {
        if (p.type === "input_image" && p.image_url) return { type: "image_url", image_url: { url: p.image_url } };
        if (p.type === "input_file" && p.file_data) return { type: "file", file: { file_data: p.file_data, filename: p.filename } };
        return { type: "text", text: p.text ?? "" };
      });
      msgs.push({ role: it.role ?? "user", content });
    } else if (it.type === "function_call") {
      msgs.push({ role: "assistant", content: "", tool_calls: [{ id: it.call_id, type: "function", function: { name: it.name, arguments: it.arguments } }] });
    } else if (it.type === "function_call_output") {
      msgs.push({ role: "tool", tool_call_id: it.call_id, content: typeof it.output === "string" ? it.output : JSON.stringify(it.output) });
    }
  }
  return msgs;
}

/**
 * If the model called the emulated image_generation built-in, swap the
 * function_call item for a real image_generation_call (SVG pipeline result).
 */
export async function resolveBuiltinCalls(normBody, final) {
  const last = final.output[final.output.length - 1];
  if (!normBody.__imageGen || last?.type !== "function_call" || last.name !== "image_generation") return final;
  try {
    const args = JSON.parse(last.arguments || "{}");
    const svg = await generateImage(args.prompt ?? "");
    final.output[final.output.length - 1] = {
      id: rid("ig"), type: "image_generation_call", status: "completed",
      result: Buffer.from(svg).toString("base64"),
    };
  } catch { /* leave function_call as-is on failure */ }
  return final;
}

/**
 * Assemble a Response object from generated text. Parallel tool calls each
 * become their own function_call output item; narration around the call JSON
 * is salvaged as output_text alongside them.
 */
export function buildResponse(id, text, body, usage, status = "completed", thought = "") {
  const parsed = body.tools?.length ? parseToolCalls(text, body.tools) : null;
  const calls = parsed?.calls?.length ? parsed.calls : null;
  const clean = calls ? stripToolJson(text) : applyPostHoc(text, body);
  const output = [];
  if (thought) {
    output.push({ id: rid("rs"), type: "reasoning", status: "completed", summary: [{ type: "summary_text", text: thought }] });
  }
  if (calls) {
    if (clean) {
      output.push({ id: rid("msg"), type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: clean, annotations: [] }] });
    }
    for (const c of calls) {
      output.push({ type: "function_call", id: rid("fc"), call_id: c.id, name: c.function.name, arguments: c.function.arguments, status: "completed" });
    }
  } else {
    output.push({ id: rid("msg"), type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: clean, annotations: [] }] });
  }
  const it = usage?.inputTokens ?? estimateTokens(JSON.stringify(body.messages));
  const ot = usage?.outputTokens ?? estimateTokens(calls ? calls.map((c) => c.function.arguments).join("") : clean);
  return {
    id, object: "response", created_at: Math.floor(Date.now() / 1000), status,
    model: body.model ?? DEVIN_MODEL, output, output_text: clean,
    usage: {
      input_tokens: it, output_tokens: ot, total_tokens: usage?.totalTokens ?? it + ot,
      ...(usage?.cachedReadTokens ? { input_tokens_details: { cached_tokens: usage.cachedReadTokens } } : {}),
      ...(!usage ? { estimated: true } : {}),
    },
    store: body.store ?? true, metadata: body.metadata ?? {},
    previous_response_id: body.previous_response_id ?? null,
  };
}

/**
 * Shared Responses normalization: returns {convKey, normBody} or {error}.
 * Built-in tool declarations: function tools pass through; image_generation
 * becomes a real callable (SVG pipeline); web_search maps to the agent's
 * native tools via a hint; the rest are accepted but have no backend
 * equivalent (code_interpreter/local_shell need exec — denied by policy).
 */
export function normalizeResponsesRequest(body, sessionHeader) {
  let convKey;
  if (body.previous_response_id) {
    const prev = respStore.get(body.previous_response_id);
    if (!prev) return { error: `previous_response_id '${body.previous_response_id}' not found` };
    convKey = prev.convKey;
  } else {
    convKey = `resp:${body.user ?? sessionHeader ?? crypto.randomUUID()}`;
  }
  const fnTools = [], builtinNotes = [];
  let hasImageGen = false;
  for (const t of body.tools ?? []) {
    if (t.type === "image_generation") { hasImageGen = true; continue; }
    if (t.type === "web_search" || t.type === "web_search_preview") { builtinNotes.push("live web search and URL fetching"); continue; }
    if (t.type === "function") {
      fnTools.push(t.function ? t : { type: "function", function: { name: t.name, description: t.description, parameters: t.parameters, strict: t.strict } });
    }
    // file_search/code_interpreter/local_shell/computer_use/mcp etc: dropped —
    // no honest backend equivalent under the read-only policy.
  }
  if (hasImageGen) fnTools.push({
    type: "function",
    function: {
      name: "image_generation",
      description: "Generate an image from a text prompt. Returns an image_generation_call result.",
      parameters: { type: "object", properties: { prompt: { type: "string" }, size: { type: "string" } }, required: ["prompt"] },
    },
  });

  const normBody = {
    model: body.model,
    messages: [
      ...(body.instructions ? [{ role: "system", content: body.instructions }] : []),
      ...(builtinNotes.length ? [{ role: "system", content: `Built-in tools declared by the client (${builtinNotes.join(", ")}) are available through your own internal tools — use them when the request needs them.` }] : []),
      ...responsesInputToMessages(body.input),
    ],
    tools: fnTools,
    __imageGen: hasImageGen,
    tool_choice: body.tool_choice,
    max_tokens: body.max_output_tokens,
    user: body.user,
    previous_response_id: body.previous_response_id ?? null,
    store: body.store,
    metadata: body.metadata,
    reasoning_effort: body.reasoning?.effort ?? body.reasoning_effort,
    thought_level: body.thought_level,
    speed: body.speed,
    response_format: body.text?.format?.type === "json_object"
      ? { type: "json_object" }
      : body.text?.format?.type === "json_schema"
        ? { type: "json_schema", json_schema: { name: body.text.format.name ?? "response", schema: body.text.format.schema ?? {}, strict: body.text.format.strict ?? true } }
        : undefined,
  };
  return { convKey, normBody };
}
