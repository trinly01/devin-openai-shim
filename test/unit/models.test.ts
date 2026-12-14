// test/unit/models.test.js — lib/models.js is pure, so these run in
// milliseconds with no CLI, no server, no tokens. The decomposition cases
// encode the CLI's own suffix vocabulary — if a case here breaks, serving
// decisions silently misconfigure sessions.

import { test } from "node:test";
import assert from "node:assert/strict";
import { closestLevel, decomposeModelUid as decompose, effortToThought, THOUGHT_RANK } from "../../lib/models.ts";

// Test convenience: the fixtures decompose real uids — never null.
const decomposeModelUid = (uid: string, uids?: Set<string>) => decompose(uid, uids)!;

// Representative slice of the real ACP base-model list (185 entries in prod).
const BASE = new Set([
  "swe-2-high", "swe-2-medium-priority",
  "swe-2-1-medium", "swe-2-1-priority",
  "swe-1-6-medium",
]);

test("decompose: exact base uid passes through unchanged", () => {
  assert.deepEqual(decomposeModelUid("swe-2-high", BASE), { base: "swe-2-high" });
});

test("decompose: thought-only variant picks family base with medium default", () => {
  assert.deepEqual(decomposeModelUid("swe-2-1-high", BASE), {
    base: "swe-2-1-medium", thought: "high", speed: undefined,
  });
});

test("decompose: lightning suffix means ultrafast speed", () => {
  assert.deepEqual(decomposeModelUid("swe-2-1-low-lightning", BASE), {
    base: "swe-2-1-medium", thought: "low", speed: "ultrafast",
  });
});

test("decompose: priority variants resolve to the -priority base entry", () => {
  // Verified against the CLI's own --model decomposition on v3000.17.16.
  assert.deepEqual(decomposeModelUid("swe-2-1-max-priority", BASE), {
    base: "swe-2-1-priority", thought: "max", speed: undefined,
  });
});

test("decompose: xhigh must win over high — '-high' is a suffix of '-xhigh'", () => {
  const d = decomposeModelUid("swe-2-1-xhigh", BASE);
  assert.equal(d.thought, "xhigh");
  assert.equal(d!.base, "swe-2-1-medium");
});

test("decompose: swe-2 family falls back to the -high base entry", () => {
  // The swe-2 family has no plain `swe-2` or `swe-2-medium` in the ACP list —
  // only swe-2-high — so variants resolve onto it with their thought level.
  assert.deepEqual(decomposeModelUid("swe-2-max", BASE), {
    base: "swe-2-high", thought: "max", speed: undefined,
  });
  assert.deepEqual(decomposeModelUid("swe-2-medium", BASE), {
    base: "swe-2-high", thought: "medium", speed: undefined,
  });
});

test("decompose: unknown exotic uid returns null (dedicated-process fallback)", () => {
  assert.equal(decomposeModelUid("grok-4-fusion-high", BASE), null);
  assert.equal(decomposeModelUid("totally-unknown", BASE), null);
});

test("decompose: no base list yet is optimistic; empty list rejects", () => {
  assert.deepEqual(decomposeModelUid("anything", undefined), { base: "anything" });
  assert.equal(decomposeModelUid("anything", new Set()), null);
});

test("closestLevel: exact match wins", () => {
  assert.equal(closestLevel("high", ["medium", "high", "max"]), "high");
});

test("closestLevel: clamps to nearest available rank", () => {
  assert.equal(closestLevel("high", ["medium", "max"]), "medium"); // dist 1 vs 2
  assert.equal(closestLevel("xhigh", ["low", "high"]), "high");
  assert.equal(closestLevel("low", ["high", "max"]), "high");
});

test("closestLevel: unknown level → null; no info → passthrough", () => {
  assert.equal(closestLevel("banana", ["low", "high"]), null);
  assert.equal(closestLevel("high", []), "high");
  assert.equal(closestLevel("high", undefined), "high");
});

test("effortToThought: OpenAI vocabulary mapping", () => {
  assert.equal(effortToThought("none"), "low");
  assert.equal(effortToThought("minimal"), "low");
  assert.equal(effortToThought("low"), "low");
  assert.equal(effortToThought("medium"), "medium");
  assert.equal(effortToThought("high"), "high");
  assert.equal(effortToThought("xhigh"), "xhigh");
  assert.equal(effortToThought("max"), "max");
});

test("effortToThought: auto/unknown/garbage → null (no override)", () => {
  assert.equal(effortToThought("auto"), null);
  assert.equal(effortToThought(null), null);
  assert.equal(effortToThought(undefined), null);
  assert.equal(effortToThought("extreme"), null);
});

test("THOUGHT_RANK ordering invariant — clamping depends on it", () => {
  assert.deepEqual(THOUGHT_RANK, ["low", "medium", "high", "xhigh", "max"]);
});
