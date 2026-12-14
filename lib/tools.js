// lib/tools.js — PURE tool-calling emulation logic. No I/O. This module is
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

/**
 * Scan `text` starting at index `start` (which must be a `{`) for the end of
 * a balanced JSON object, respecting strings and escapes. Returns the index
 * one past the closing brace, or -1 when the object never closes.
 * @param {string} text
 * @param {number} start
 * @returns {number}
 */
function scanJsonEnd(text, start) {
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

/**
 * Locate the first complete JSON object in `text` whose first key is
 * `tool_call` or `tool_calls`. Returns { json, start, end } or null when no
 * such object exists (including when one starts but never closes — the
 * caller treats that as plain content).
 * @param {string} text
 * @returns {{json: string, start: number, end: number}|null}
 */
export function extractToolJson(text) {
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

/**
 * @typedef {Object} ParsedToolCalls
 * @property {Array} calls - OpenAI-shaped tool_calls (id/type/index/function)
 * @property {boolean} malformed - tool JSON was found but broken somehow
 * @property {string[]} problems - human-readable validation problems (repair hints)
 * @property {{start:number,end:number}} span - where the JSON sat in the source text
 */

/**
 * Parse the tool-call JSON out of a model reply. Returns null when the reply
 * contains no tool JSON at all (a normal answer). When tool JSON is present:
 *  - `calls` is the array of OpenAI-shaped tool_calls in emission order
 *    (index fields set correctly for parallel calls),
 *  - `malformed`/`problems` flag repairable breakage: unparseable JSON,
 *    missing/invalid fields, arguments that aren't valid JSON,
 *  - hallucinated function names pass through in `calls` but are noted in
 *    `problems` so the caller may choose a corrective turn.
 * @param {string} text - full model reply
 * @param {Array} [tools] - OpenAI tools array the client declared
 * @returns {ParsedToolCalls|null}
 */
export function parseToolCalls(text, tools) {
  const found = extractToolJson(text);
  if (!found) return null;
  const problems = [];
  let parsed = null;
  try {
    parsed = JSON.parse(found.json);
  } catch {
    return { calls: [], malformed: true, problems: ["tool-call JSON did not parse"], span: { start: found.start, end: found.end } };
  }
  let rawCalls = [];
  if (Array.isArray(parsed.tool_calls)) rawCalls = parsed.tool_calls;
  else if (parsed.tool_call && typeof parsed.tool_call === "object") rawCalls = [parsed.tool_call];
  else {
    return { calls: [], malformed: true, problems: ["tool JSON had no usable tool_call/tool_calls payload"], span: { start: found.start, end: found.end } };
  }
  const declared = new Set((tools ?? []).filter((t) => t.type === "function").map((t) => t.function?.name));
  const calls = [];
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
 * @param {string} text
 * @returns {string}
 */
export function stripToolJson(text) {
  const found = extractToolJson(text);
  if (!found) return text;
  return (text.slice(0, found.start) + text.slice(found.end)).trim();
}

/**
 * The system-prompt preamble teaching the model the emulation contract.
 * Kept terse — every token here is prepended to every tool-calling turn.
 * @param {Array} tools
 * @param {string|object} [toolChoice]
 * @returns {string}
 */
export function toolsPreamble(tools, toolChoice) {
  const specs = tools
    .filter((t) => t.type === "function")
    .map((t) => JSON.stringify(t.function))
    .join("\n");
  const forced = typeof toolChoice === "object" ? toolChoice?.function?.name : null;
  const mode = forced
    ? `must call the function "${forced}" and only it. You`
    : toolChoice === "required" ? "must" : toolChoice === "none" ? "must NOT" : "may, if needed,";
  return [
    `You ${mode} call a function. Available functions:`,
    specs,
    `To call ONE function, respond with ONLY this JSON object and nothing else:`,
    `{"tool_call": {"name": "<function_name>", "arguments": <json object>}}`,
    `To call SEVERAL functions in parallel (independent of each other), use:`,
    `{"tool_calls": [{"name": "<function_name>", "arguments": <json object>}, ...]}`,
    `Do not narrate or explain a plan first, and do not attempt to perform the action yourself — the calling application executes it when you emit the JSON.`,
    `If you do not call a function, respond normally.`,
    ``,
  ].join("\n");
}

/**
 * Streaming leak guard. While the accumulated output is still consistent
 * with a tool-call JSON prefix (`{"tool_call…` modulo whitespace), chunks
 * are withheld — otherwise clients see raw emulation JSON streaming past as
 * content before the final tool_calls delta. The instant output diverges
 * from that prefix, everything buffered flushes verbatim and the guard
 * switches to passthrough, so ordinary answers (including `json_object`
 * responses!) stream with at most a few chunks of added latency.
 *
 * States: buffering → passthrough | suppressed.
 * Known limitation: narration BEFORE the JSON flips the guard to passthrough
 * early, so a narrated call still leaks (same as the pre-guard behavior) —
 * the strict preamble plus corrective retry make that path rare.
 *
 * @returns {{push(chunk: string): string[], finish(): string[]}}
 *   push returns content pieces safe to emit now; finish flushes any
 *   remainder once generation ends (buffered-but-incomplete → emit so
 *   nothing is lost; suppressed → nothing further).
 */
export function createStreamGuard() {
  // The two exact key prefixes. Consistency means: compact is either a
  // prefix of one pattern (still typing the key) or starts with one (inside
  // the payload — arbitrary content until close). Anything else diverges at
  // the exact character it stops being a tool call — e.g. a json_object
  // field literally named "tool_called" flips to passthrough at the `e`,
  // costing only a few chunks of latency, never leaked or lost content.
  const KEY_PATTERNS = [`{"tool_call"`, `{"tool_calls"`];
  const TOOL_START = /^\s*\{\s*"tool_calls?"\s*:/;
  const isConsistent = (c) =>
    KEY_PATTERNS.some((k) => c.startsWith(k)) || KEY_PATTERNS.some((k) => k.startsWith(c));
  let buf = "";
  let state = "buffering";
  return {
    push(chunk) {
      if (state === "suppressed") return [];
      if (state === "passthrough") return [chunk];
      buf += chunk;
      // Whitespace can't carry meaning inside the key literal region (even
      // the key string is exact), so compact it away for the comparison.
      const compact = buf.replace(/\s/g, "");
      if (compact.length === 0) return [];
      if (buf.includes("{") && TOOL_START.test(buf)) {
        const end = scanJsonEnd(buf, buf.indexOf("{"));
        if (end !== -1) {
          // Complete tool JSON — suppress it (and anything after; trailing
          // junk past a tool call is never real content).
          state = "suppressed";
          return [];
        }
      }
      if (isConsistent(compact)) {
        return []; // still consistent with the tool-call prefix — keep buffering
      }
      // Diverged: definitely ordinary content.
      state = "passthrough";
      const out = buf;
      buf = "";
      return [out];
    },
    finish() {
      if (state === "buffering" && buf.trim()) {
        // Generation ended with an incomplete something — never lose text.
        const out = buf;
        buf = "";
        return [out];
      }
      return [];
    },
  };
}
