// lib/tools.ts — PURE tool-calling emulation logic. No I/O. This module is
// the heart of the shim's primary workload: clients (OpenClaw, Directus,
// agent frameworks) declare function tools and execute the calls themselves;
// the agent's job is to emit correct call JSON, and this module's job is to
// describe, detect, parse, validate, and stream-guard that JSON.
//
// Wire contract taught to the model (see toolsPreamble):
//   single call:   {"tool_call":  {"name": "<fn>", "arguments": {...}}}
//   parallel:      {"tool_calls": [{"name": ..., "arguments": {...}}, ...]}
//
// Invariants:
//  - Parsing never throws. Anything unparseable surfaces as `malformed` so
//    the generation layer can decide on a corrective retry.
//  - Hallucinated function names pass through (the client sees them and can
//    correct or error) but are flagged in `problems`.
//  - The stream guard only ever *withholds* content that is still
//    consistent with a tool-call JSON prefix; the moment output diverges it
//    flushes verbatim — worst case is a few chunks of added latency, never
//    lost or altered content.

import crypto from "node:crypto";
import type { Tool, ToolCall, ToolChoice } from "./types.ts";

/**
 * Scan `text` starting at index `start` (which must be a `{`) for the end of
 * a balanced JSON object, respecting strings and escapes. Returns the index
 * one past the closing brace, or -1 when the object never closes.
 */
function scanJsonEnd(text: string, start: number): number {
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (esc) { esc = false; continue; }
    if (inStr) {
      if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

export interface ToolJsonSpan {
  json: string;
  start: number;
  end: number;
}

/**
 * Locate the first complete JSON object in `text` whose first key is
 * `tool_call` or `tool_calls`. Returns { json, start, end } or null when no
 * such object exists (including when one starts but never closes — the
 * caller treats that as plain content).
 */
export function extractToolJson(text: string): ToolJsonSpan | null {
  const markerRe = /^\s*"tool_calls?"/;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "{") continue;
    if (!markerRe.test(text.slice(i + 1, i + 20))) continue;
    const end = scanJsonEnd(text, i);
    if (end === -1) return null;
    return { json: text.slice(i, end), start: i, end };
  }
  return null;
}

export interface ParsedToolCalls {
  /** OpenAI-shaped tool_calls (id/type/index/function). */
  calls: ToolCall[];
  /** Tool JSON was found but broken somehow. */
  malformed: boolean;
  /** Human-readable validation problems (repair hints). */
  problems: string[];
  /** Where the JSON sat in the source text. */
  span: { start: number; end: number };
}

/**
 * Parse the tool-call JSON out of a model reply. Returns null when the reply
 * contains no tool JSON at all (a normal answer). When tool JSON is present:
 *  - `calls` is the array of OpenAI-shaped tool_calls in emission order
 *    (index fields set correctly for parallel calls),
 *  - `malformed`/`problems` flag repairable breakage: unparseable JSON,
 *    missing/invalid fields, arguments that aren't valid JSON,
 *  - hallucinated function names pass through in `calls` but are noted in
 *    `problems` so the caller may choose a corrective turn.
 */
export function parseToolCalls(text: string, tools?: Tool[]): ParsedToolCalls | null {
  const found = extractToolJson(text);
  if (!found) return null;
  const problems: string[] = [];
  let parsed: { tool_call?: unknown; tool_calls?: unknown };
  try {
    parsed = JSON.parse(found.json);
  } catch {
    return { calls: [], malformed: true, problems: ["tool-call JSON did not parse"], span: { start: found.start, end: found.end } };
  }
  let rawCalls: Array<{ name?: unknown; arguments?: unknown } | null> = [];
  if (Array.isArray(parsed.tool_calls)) rawCalls = parsed.tool_calls;
  else if (parsed.tool_call && typeof parsed.tool_call === "object") rawCalls = [parsed.tool_call as { name?: unknown; arguments?: unknown }];
  else {
    return { calls: [], malformed: true, problems: ["tool JSON had no usable tool_call/tool_calls payload"], span: { start: found.start, end: found.end } };
  }
  const declared = new Set((tools ?? []).filter((t) => t.type === "function").map((t) => t.function?.name));
  const calls: ToolCall[] = [];
  rawCalls.forEach((c, index) => {
    if (!c || typeof c.name !== "string" || !c.name) {
      problems.push(`call #${index + 1} is missing a function name`);
      return;
    }
    let args = c.arguments;
    if (args == null) args = {};
    if (typeof args === "string") {
      try { JSON.parse(args); } catch { problems.push(`arguments for "${c.name}" are a string that is not valid JSON`); }
    } else if (typeof args !== "object" || Array.isArray(args)) {
      problems.push(`arguments for "${c.name}" are ${Array.isArray(args) ? "an array" : typeof args}, expected an object`);
      args = {};
    }
    if (declared.size && !declared.has(c.name)) {
      problems.push(`"${c.name}" is not one of the declared functions`);
    }
    calls.push({
      id: `call_${crypto.randomBytes(12).toString("hex")}`,
      type: "function",
      index, // required by strict OpenAI clients in streamed deltas
      function: {
        name: c.name,
        arguments: typeof args === "string" ? args : JSON.stringify(args),
      },
    });
  });
  return {
    calls,
    malformed: !calls.length || problems.length > 0,
    problems,
    span: { start: found.start, end: found.end },
  };
}

/**
 * Strip the tool-call JSON (and any surrounding whitespace) out of a reply,
 * leaving narration the model may have added around it. Used when content is
 * surfaced alongside/beside calls.
 */
export function stripToolJson(text: string): string {
  const found = extractToolJson(text);
  if (!found) return text;
  return (text.slice(0, found.start) + text.slice(found.end)).trim();
}

/**
 * The system-prompt preamble teaching the model the emulation contract.
 * Few-shot example included on purpose: format compliance on the FIRST
 * attempt is what avoids the corrective retry (a full extra agent turn),
 * and models follow concrete examples far more reliably than abstract
 * shape descriptions. The example uses a function (`send_email`) that is
 * deliberately NOT one of the declared tools, so there is no example to
 * copy verbatim.
 */
export function toolsPreamble(tools: Tool[], toolChoice?: ToolChoice): string {
  const specs = tools
    .filter((t) => t.type === "function")
    .map((t) => JSON.stringify(t.function))
    .join("\n");
  const forced = (typeof toolChoice === "object" && toolChoice) ? toolChoice.function?.name : null;
  const obligation = forced
    ? `You MUST call the function "${forced}" — no other function, and a plain-text answer is not acceptable.`
    : toolChoice === "required"
      ? `You MUST call at least one function — a plain-text answer is not acceptable.`
      : toolChoice === "none"
        ? `You must NOT call any function — answer in plain text.`
        : `If no function is needed to answer the user, respond normally in plain text instead.`;
  return [
    `The calling application executes functions on your behalf. To use one, you emit a JSON object — the application performs the action, not you. Never narrate, never describe a plan, never attempt the action yourself.`,
    `Available functions:`,
    specs,
    `To call ONE function, your ENTIRE reply must be exactly one JSON object:`,
    `{"tool_call": {"name": "<function_name>", "arguments": {…}}}`,
    `To call SEVERAL independent functions in parallel:`,
    `{"tool_calls": [{"name": "<function_name>", "arguments": {…}}, …]}`,
    `Example of a correct reply (for a hypothetical send_email function):`,
    `{"tool_call": {"name": "send_email", "arguments": {"to": "sam@example.com", "subject": "Hi", "body": "Hello!"}}}`,
    `Rules:`,
    `- No text before or after the JSON. No markdown fences. No explanation.`,
    `- "arguments" must be a JSON object matching the function's declared parameters.`,
    obligation,
    ``,
  ].join("\n");
}

/**
 * Streaming leak redactor. Tool-call emulation JSON must never reach the
 * client as content — it is delivered structurally in the final tool_calls
 * delta — no matter WHERE in the reply it appears: pure output, or after
 * narration the model added despite the preamble. This is a scanning state
 * machine, not just a prefix guard:
 *
 *   scan — emitting ordinary content while watching for a candidate
 *          `{` + `"tool_call(s)"` signature anywhere (even mid-reply);
 *   hold — candidate confirmed: buffering until the balanced JSON object
 *          closes, then dropping it wholesale.
 *
 * Content guarantees:
 *  - ordinary text (including unrelated JSON, e.g. json_object replies)
 *    passes through with at most a few chunks of latency — the only text
 *    ever dropped is COMPLETE well-formed tool-call emulation JSON;
 *  - narration before/after a call streams as normal content (legitimate
 *    OpenAI semantics: content alongside tool_calls);
 *  - a candidate that never closes flushes verbatim at finish() — broken
 *    emulation is degraded but never silently lost.
 *
 */
export interface StreamGuard {
  /** Push a generated chunk; returns content pieces safe to emit now. */
  push(chunk: string): string[];
  /** Flush any remainder once generation ends. */
  finish(): string[];
}

export function createStreamGuard(): StreamGuard {
  /**
   * Partial-match status of the tool signature AFTER an opening brace:
   * optional whitespace, the exact key `"tool_call"`/`"tool_calls"`,
   * optional whitespace, colon. Returns "match" | "partial" | "diverged".
   */
  function sigStatus(s: string): "match" | "partial" | "diverged" {
    let i = 0;
    const n = s.length;
    const ws = () => { while (i < n && /\s/.test(s[i])) i++; };
    ws();
    if (i === n) return "partial";
    if (s[i] !== '"') return "diverged";
    i++;
    for (const ch of "tool_call") {
      if (i === n) return "partial";
      if (s[i] !== ch) return "diverged";
      i++;
    }
    if (i === n) return "partial";
    if (s[i] === "s") {
      i++;
      if (i === n) return "partial";
    }
    if (s[i] !== '"') return "diverged";
    i++;
    ws();
    if (i === n) return "partial";
    return s[i] === ":" ? "match" : "diverged";
  }

  let buf = "";
  let state: "scan" | "hold" = "scan";
  return {
    push(chunk: string): string[] {
      buf += chunk;
      const out: string[] = [];
      // Process the buffer as far as decidable; whatever can't be judged
      // yet (partial signature, unclosed candidate) stays buffered.
      for (;;) {
        if (state === "hold") {
          const end = scanJsonEnd(buf, 0);
          if (end === -1) break; // still typing the object — keep buffering
          buf = buf.slice(end); // drop the complete emulation JSON wholesale
          state = "scan";
          continue;
        }
        // scan state
        const brace = buf.indexOf("{");
        if (brace === -1) {
          if (buf) out.push(buf);
          buf = "";
          break;
        }
        if (brace > 0) {
          out.push(buf.slice(0, brace));
          buf = buf.slice(brace);
        }
        // buf now starts at '{'
        const status = sigStatus(buf.slice(1));
        if (status === "match") {
          state = "hold";
          continue;
        }
        if (status === "partial") break; // need more chunks to decide
        // diverged — the brace is ordinary content; emit it and rescan
        out.push("{");
        buf = buf.slice(1);
      }
      return out.filter((p) => p.length);
    },
    finish(): string[] {
      // Incomplete leftovers are never complete tool JSON (that would have
      // been dropped already), so everything remaining is real content.
      if (!buf) return [];
      const out = buf;
      buf = "";
      return [out];
    },
  };
}
