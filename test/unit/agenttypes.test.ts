// test/unit/agenttypes.test.ts — the virtual agent-model vocabulary is a
// closed contract: orchestration clients hardcode these names, so a rename
// or a collision with a real model uid is a breaking change. These tests
// pin the vocabulary and its structural invariants.

import { test } from "node:test";
import assert from "node:assert/strict";
import { AGENT_TYPES, agentTypeMeta, virtualAgentMeta, isVirtualAgentModel } from "../../lib/agenttypes.ts";

test("every exposed type is a real CLI --agent-type value", () => {
  // The CLI documents exactly: summarizer, review, codemap, lister.
  // lister is deliberately excluded — internal utility, not conversational.
  const exposed = AGENT_TYPES.map((a) => a.type);
  assert.deepEqual(exposed.sort(), ["codemap", "review", "summarizer"]);
});

test("virtual model names are namespaced and collision-free", () => {
  for (const a of AGENT_TYPES) {
    assert.ok(a.model.startsWith("devin-"), `virtual model '${a.model}' must carry the devin- namespace`);
    // Real model uids look like swe-2-1-medium / opus-4-5 — the devin-
    // prefix can never collide because family slugs never start with it.
    assert.equal(a.model, `devin-${a.type}`);
  }
});

test("virtualAgentMeta round-trips and rejects ordinary uids", () => {
  assert.equal(virtualAgentMeta("devin-summarizer")?.type, "summarizer");
  assert.equal(virtualAgentMeta("devin-review")?.type, "review");
  assert.equal(virtualAgentMeta("devin-codemap")?.type, "codemap");
  assert.equal(virtualAgentMeta("swe-2-1-medium"), null);
  assert.equal(virtualAgentMeta("devin-summarizerx"), null); // exact match only
  assert.equal(virtualAgentMeta("Devin-Summarizer"), null);  // case-sensitive — wire ids are exact
  assert.equal(virtualAgentMeta(""), null);
});

test("agentTypeMeta resolves by CLI type value", () => {
  assert.equal(agentTypeMeta("summarizer")?.model, "devin-summarizer");
  assert.equal(agentTypeMeta("lister"), null); // deliberately unexposed
});

test("isVirtualAgentModel agrees with virtualAgentMeta", () => {
  for (const a of AGENT_TYPES) assert.equal(isVirtualAgentModel(a.model), true);
  assert.equal(isVirtualAgentModel("swe-2-1-high-lightning"), false);
});

test("summarizer is tool-less — the cheap orchestration workhorse", () => {
  // This invariant is why devin-summarizer exists: no tools, no tool-call
  // latency, minimal tokens. If the harness ever gains tools the catalog
  // metadata must be revisited.
  assert.equal(agentTypeMeta("summarizer")?.tools, "none");
});
