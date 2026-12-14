// test/unit/convert.test.js — transcript flattening, post-hoc constraints,
// usage mapping. The tool-pairing cases matter most: on multi-round tool
// loops the model correlates results to calls ONLY through these annotations.

import { test } from "node:test";
import assert from "node:assert/strict";
import { applyPostHoc, contentText, deltaMessages, estimateTokens, flattenMessages, realUsage } from "../../lib/convert.ts";

test("delta: tool results after the last assistant message ARE the delta", () => {
  // The multi-round tool loop — the shim's primary workload. Dropping the
  // tool result here is the exact bug this function exists to prevent.
  const msgs = [
    { role: "system", content: "preamble" },
    { role: "user", content: "weather?" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_1", function: { name: "get_weather", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call_1", content: `{"temp":18}` },
  ];
  const d = deltaMessages(msgs);
  assert.equal(d.length, 1);
  assert.equal(d[0].role, "tool");
});

test("delta: trailing user message after tool result is included", () => {
  const msgs = [
    { role: "user", content: "weather?" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1" }] },
    { role: "tool", tool_call_id: "c1", content: "{}" },
    { role: "user", content: "so?" },
  ];
  const d = deltaMessages(msgs);
  assert.deepEqual(d.map((m) => m.role), ["tool", "user"]);
});

test("delta: no assistant message → trailing user-ward sequence only", () => {
  // Clients that don't echo assistant replies: forwarding the whole array
  // would duplicate what the session already has.
  const msgs = [
    { role: "system", content: "preamble" },
    { role: "user", content: "first" },
    { role: "user", content: "second" },
  ];
  const d = deltaMessages(msgs);
  assert.deepEqual(d.map((m) => m.content), ["second"]);
});

test("delta: array ending in assistant → empty (caller falls back)", () => {
  const d = deltaMessages([{ role: "user", content: "hi" }, { role: "assistant", content: "yo" }]);
  assert.equal(d.length, 0);
});

test("flatten: basic roles prefix in order", () => {
  const t = flattenMessages([
    { role: "system", content: "be nice" },
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
  ]);
  assert.equal(t, "SYSTEM: be nice\n\nUSER: hi\n\nASSISTANT: hello");
});

test("flatten: multi-part content keeps only text parts", () => {
  const t = flattenMessages([
    { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:..." } }, { type: "text", text: "at this" }] },
  ]);
  assert.equal(t, "USER: look\nat this");
});

test("flatten: assistant tool_calls carry their ids for correlation", () => {
  const t = flattenMessages([
    { role: "assistant", content: "", tool_calls: [{ id: "call_abc", type: "function", function: { name: "get_weather", arguments: `{"city":"Paris"}` } }] },
  ]);
  assert.ok(t.includes(`get_weather({"city":"Paris"})`));
  assert.ok(t.includes("id=call_abc"), "call id must survive flattening");
});

test("flatten: tool results pair back to the call id", () => {
  const t = flattenMessages([
    { role: "tool", tool_call_id: "call_abc", content: `{"temp": 18}` },
  ]);
  assert.equal(t, `TOOL RESULT call_abc: {"temp": 18}`);
});

test("flatten: legacy tool messages without id degrade gracefully", () => {
  const t = flattenMessages([{ role: "tool", content: "result" }]);
  assert.equal(t, "TOOL: result");
});

test("applyPostHoc: stop sequences truncate at first match", () => {
  assert.equal(applyPostHoc("hello STOP world", { stop: "STOP" }), "hello ");
  assert.equal(applyPostHoc("hello world", { stop: ["ZZZ", "wor"] }), "hello ");
});

test("applyPostHoc: token cap truncates at ~4 chars/token", () => {
  assert.equal(applyPostHoc("x".repeat(100), { max_tokens: 10 }).length, 40);
  assert.equal(applyPostHoc("x".repeat(100), { max_completion_tokens: 5 }).length, 20);
});

test("realUsage: real counts pass through incl. cached tokens", () => {
  const u = realUsage({ inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedReadTokens: 80 }, 1, 1);
  assert.equal(u.prompt_tokens, 100);
  assert.equal(u.completion_tokens, 20);
  assert.equal(u.prompt_tokens_details!.cached_tokens, 80);
  assert.equal(u.estimated, undefined);
});

test("realUsage: missing usage falls back to flagged estimates", () => {
  const u = realUsage(null, 10, 5);
  assert.equal(u.total_tokens, 15);
  assert.equal(u.estimated, true);
});

test("contentText handles string, parts array, and null", () => {
  assert.equal(contentText("hi"), "hi");
  assert.equal(contentText([{ type: "text", text: "a" }, { type: "text", text: "b" }]), "a\nb");
  assert.equal(contentText(null), "");
});

test("estimateTokens is ~4 chars/token", () => {
  assert.equal(estimateTokens("x".repeat(100)), 25);
  assert.equal(estimateTokens(""), 0);
});
