// test/unit/tools.test.js — the tool-emulation logic is the shim's primary
// product surface. These tests encode the wire contract: what counts as a
// tool call, what counts as broken, and what the stream guard may withhold.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createStreamGuard, extractToolJson, parseToolCalls as parseTC, stripToolJson, toolsPreamble } from "../../lib/tools.ts";

// Test fixture convenience: every parse call in these tests expects a result.
const parseToolCalls = (text: string, tools?: Parameters<typeof parseTC>[1]) => parseTC(text, tools)!;

const TOOLS = [
  { type: "function", function: { name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } } } } },
  { type: "function", function: { name: "create_record", parameters: { type: "object" } } },
];

// --- extractToolJson -------------------------------------------------------

test("extract: finds a single call object", () => {
  const f = extractToolJson(`{"tool_call": {"name": "get_weather", "arguments": {"city": "Paris"}}}`);
  assert.ok(f);
  assert.equal(JSON.parse(f.json).tool_call.name, "get_weather");
});

test("extract: braces inside strings don't end the scan early", () => {
  const text = `{"tool_call": {"name": "a", "arguments": {"text": "use } and { freely"}}}`;
  const f = extractToolJson(text);
  assert.ok(f);
  assert.equal(f.end, text.length);
});

test("extract: ignores ordinary JSON (json_object answers must not match)", () => {
  assert.equal(extractToolJson(`{"answer": 42}`), null);
  assert.equal(extractToolJson(`{"tool_called": true}`), null); // close but wrong key
});

test("extract: unclosed object → null (treated as plain content)", () => {
  assert.equal(extractToolJson(`{"tool_call": {"name": "x"`), null);
});

test("extract: narration before the JSON still locates it", () => {
  const f = extractToolJson(`Let me check.\n\n{"tool_call": {"name": "a", "arguments": {}}}`);
  assert.ok(f);
  assert.ok(f.start > 0);
});

// --- parseToolCalls --------------------------------------------------------

test("parse: single call → one OpenAI-shaped tool_call", () => {
  const p = parseToolCalls(`{"tool_call": {"name": "get_weather", "arguments": {"city": "Paris"}}}`, TOOLS);
  assert.equal(p.calls.length, 1);
  assert.equal(p.calls[0].function.name, "get_weather");
  assert.equal(p.calls[0].function.arguments, `{"city":"Paris"}`);
  assert.equal(p.calls[0].type, "function");
  assert.equal(p.calls[0].index, 0);
  assert.match(p.calls[0].id, /^call_/);
  assert.equal(p.malformed, false);
  assert.deepEqual(p.problems, []);
});

test("parse: parallel array → multiple index-corrected calls", () => {
  const p = parseToolCalls(
    `{"tool_calls": [{"name": "get_weather", "arguments": {"city": "Paris"}}, {"name": "create_record", "arguments": {"x": 1}}]}`,
    TOOLS,
  );
  assert.equal(p.calls.length, 2);
  assert.equal(p.calls[0].index, 0);
  assert.equal(p.calls[1].index, 1);
  assert.equal(p.calls[1].function.name, "create_record");
  assert.equal(p.malformed, false);
});

test("parse: no tool JSON at all → null (a normal answer)", () => {
  assert.equal(parseToolCalls("The weather in Paris is 18°C.", TOOLS), null);
  assert.equal(parseToolCalls(`{"answer": 42}`, TOOLS), null);
});

test("parse: broken JSON → malformed with a problem, no calls", () => {
  const p = parseToolCalls(`{"tool_call": {name: "x"}}`, TOOLS); // unquoted key — invalid JSON
  assert.equal(p.calls.length, 0);
  assert.equal(p.malformed, true);
  assert.ok(p.problems.length > 0);
});

test("parse: hallucinated function name passes through but flags malformed", () => {
  // Pass-through is deliberate — the client sees what the model attempted —
  // but malformed:true is what triggers the corrective retry.
  const p = parseToolCalls(`{"tool_call": {"name": "delete_everything", "arguments": {}}}`, TOOLS);
  assert.equal(p.calls.length, 1);
  assert.equal(p.calls[0].function.name, "delete_everything");
  assert.equal(p.malformed, true);
  assert.ok(p.problems.some((x) => x.includes("not one of the declared")));
});

test("parse: arguments already a string pass through when valid JSON", () => {
  const p = parseToolCalls(`{"tool_call": {"name": "get_weather", "arguments": "{\\"city\\":\\"Paris\\"}"}}`, TOOLS);
  assert.equal(p.calls[0].function.arguments, `{"city":"Paris"}`);
  assert.equal(p.malformed, false);
});

test("parse: arguments of wrong type are coerced and flagged", () => {
  const p = parseToolCalls(`{"tool_call": {"name": "get_weather", "arguments": [1,2,3]}}`, TOOLS);
  assert.equal(p.calls[0].function.arguments, "{}");
  assert.ok(p.problems.some((x) => x.includes("expected an object")));
});

test("parse: missing arguments default to empty object", () => {
  const p = parseToolCalls(`{"tool_call": {"name": "get_weather"}}`, TOOLS);
  assert.equal(p.calls[0].function.arguments, "{}");
});

test("stripToolJson removes the call and salvageable narration remains", () => {
  const stripped = stripToolJson(`Checking the weather.\n{"tool_call": {"name": "a", "arguments": {}}}`);
  assert.equal(stripped, "Checking the weather.");
  assert.equal(stripToolJson("no json here"), "no json here");
});

// --- toolsPreamble ---------------------------------------------------------

test("preamble: documents both single and parallel shapes", () => {
  const p = toolsPreamble(TOOLS, "auto");
  assert.ok(p.includes('"tool_call"'));
  assert.ok(p.includes('"tool_calls"'));
  assert.ok(p.includes("get_weather"));
});

test("preamble: forced choice names the function", () => {
  const p = toolsPreamble(TOOLS, { type: "function", function: { name: "get_weather" } });
  assert.ok(p.includes('MUST call the function "get_weather"'));
});

// --- createStreamGuard -----------------------------------------------------

/** Run chunks through a guard, return everything it emitted. */
function drain(chunks: string[]) {
  const g = createStreamGuard();
  const out = [];
  for (const c of chunks) out.push(...g.push(c));
  out.push(...g.finish());
  return out;
}

test("guard: ordinary content streams through verbatim", () => {
  const out = drain(["Hello", " world", "!"]);
  assert.equal(out.join(""), "Hello world!");
});

test("guard: a complete single call is fully suppressed — zero leak", () => {
  const json = `{"tool_call": {"name": "get_weather", "arguments": {"city": "Paris"}}}`;
  const out = drain([json.slice(0, 10), json.slice(10, 40), json.slice(40)]);
  assert.equal(out.join(""), "");
});

test("guard: the parallel array form is also fully suppressed", () => {
  const json = `{"tool_calls": [{"name": "a", "arguments": {}}, {"name": "b", "arguments": {}}]}`;
  const out = drain([json.slice(0, 7), json.slice(7, 30), json.slice(30)]);
  assert.equal(out.join(""), "");
});

test("guard: json_object answers diverge fast and stream verbatim", () => {
  const json = `{"answer": 42, "tool_count": 0}`;
  const out = drain([json.slice(0, 5), json.slice(5)]);
  assert.equal(out.join(""), json);
});

test("guard: whitespace-prefixed tool JSON is still caught", () => {
  // Leading whitespace is narration-class content and passes through —
  // what matters is the emulation JSON itself never leaks.
  const json = `  \n{"tool_call": {"name": "a", "arguments": {}}}`;
  const out = drain([json]);
  assert.equal(out.join("").trim(), "");
  assert.ok(!/"tool_calls?"/.test(out.join("")));
});

test("guard: truncated buffering flushes at finish — never lose text", () => {
  const out = drain([`{"tool_ca`]);
  assert.equal(out.join(""), `{"tool_ca`);
});

test("guard: a field merely named tool_called is not suppressed", () => {
  const json = `{"tool_called": true}`;
  const out = drain([json.slice(0, 12), json.slice(12)]);
  assert.equal(out.join(""), json);
});

test("guard: narration BEFORE the call streams, the JSON never leaks", () => {
  // The headline fix: the old prefix-only guard flipped to passthrough on
  // narration and the emulation JSON then leaked verbatim.
  const json = `{"tool_call": {"name": "get_weather", "arguments": {"city": "Paris"}}}`;
  const out = drain(["Let me check.", "\n", json.slice(0, 20), json.slice(20)]);
  const text = out.join("");
  assert.equal(text, "Let me check.\n");
  assert.ok(!/"tool_calls?"/.test(text));
});

test("guard: narration AFTER the call also passes through", () => {
  const json = `{"tool_call": {"name": "a", "arguments": {}}}`;
  const out = drain([json, " Done — called it."]);
  assert.equal(out.join(""), " Done — called it.");
});

test("guard: chunk boundary inside the signature still detects", () => {
  const json = `{"tool_call": {"name": "a", "arguments": {}}}`;
  // split mid-key: '{"too' | 'l_call": ...'
  const out = drain([json.slice(0, 5), json.slice(5, 11), json.slice(11)]);
  assert.equal(out.join(""), "");
});

test("guard: whitespace inside the signature is tolerated", () => {
  const json = `{  "tool_call" :  {"name": "a", "arguments": {}}}`;
  const out = drain([json.slice(0, 9), json.slice(9)]);
  assert.equal(out.join(""), "");
});

test("guard: braces inside argument strings don't end the hold early", () => {
  const json = `{"tool_call": {"name": "a", "arguments": {"text": "use } and { freely"}}}`;
  const out = drain([json.slice(0, 50), json.slice(50)]);
  assert.equal(out.join(""), "");
});

test("guard: an unclosed candidate flushes verbatim at finish — never lose text", () => {
  const partial = `{"tool_call": {"name": "a", "arguments": {`;
  const out = drain([partial]);
  assert.equal(out.join(""), partial);
});

test("guard: ordinary braces everywhere pass through untouched", () => {
  const text = `Use {"a": {"b": 1}} and {} liberally.`;
  const out = drain([text.slice(0, 12), text.slice(12)]);
  assert.equal(out.join(""), text);
});

test("guard: two sequential calls are both suppressed", () => {
  const j1 = `{"tool_call": {"name": "a", "arguments": {}}}`;
  const j2 = `{"tool_call": {"name": "b", "arguments": {}}}`;
  const out = drain([j1, " ", j2]);
  assert.equal(out.join(""), " ");
});
