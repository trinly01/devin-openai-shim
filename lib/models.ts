// lib/models.js — PURE model-dimension logic. No I/O, no imports from the
// rest of the shim: everything here is a function of its arguments, which is
// what makes it unit-testable without a CLI, a server, or tokens.
//
// Core problem: the Devin CLI's catalog exposes flattened variant uids
// (`swe-2-1-low-lightning`, `swe-2-1-max-priority`, …) while the ACP layer
// selects models per-session from a shorter base list. These functions map
// between the two vocabularies using the same suffix decomposition the CLI
// itself applies to `--model` at spawn (verified on v3000.17.16).

/** Ranked thought levels — ordering inferred from the catalog's own ordering. */
export const THOUGHT_RANK: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * Clamp a requested thought level onto whatever a model actually offers.
 * Returns the closest available level by rank distance, `want` unchanged when
 * no information is available, or null when `want` isn't a known level.
 */
export function closestLevel(want: string, available?: string[]): string | null {
  if (!available?.length) return want;
  if (available.includes(want)) return want;
  const wr = THOUGHT_RANK.indexOf(want);
  if (wr === -1) return null;
  let best: string | null = null, bestDist = Infinity;
  for (const a of available) {
    const ar = THOUGHT_RANK.indexOf(a);
    if (ar === -1) continue;
    const d = Math.abs(ar - wr);
    if (d < bestDist) { bestDist = d; best = a; }
  }
  return best;
}

/**
 * Map OpenAI `reasoning_effort` onto the CLI's thought-level vocabulary.
 * Returns null for unknown/auto values (caller then applies no override).
 */
export function effortToThought(effort?: string | null): string | null {
  if (!effort || effort === "auto") return null;
  const e = String(effort).toLowerCase();
  if (["none", "minimal", "low"].includes(e)) return "low";
  if (e === "medium") return "medium";
  if (e === "high") return "high";
  if (e === "xhigh") return "xhigh";
  if (e === "max") return "max";
  return null;
}

export interface ServingDecision {
  /** Base uid selectable per-session in the shared process. */
  base: string;
  /** Thought-level dimension to apply, when the uid encoded one. */
  thought?: string;
  /** Speed dimension to apply, when the uid encoded one. */
  speed?: string;
}

/**
 * Decompose a catalog model uid into the shared-process serving shape
 * `{ base, thought?, speed? }`. Returns null when the uid doesn't fit the
 * CLI's own suffix vocabulary — those exotic uids fall back to a dedicated
 * `--model` process. Verified against the CLI's identical decomposition:
 * `swe-2-1-low-lightning` → base swe-2-1-medium + low + ultrafast;
 * `swe-2-1-max-priority`  → base swe-2-1-priority + max.
 */
export function decomposeModelUid(uid: string, acpModelUids?: Set<string>): ServingDecision | null {
  if (!acpModelUids?.size) return acpModelUids ? null : { base: uid }; // no catalog yet: optimistic
  if (acpModelUids.has(uid)) return { base: uid };
  let rest = uid, speed: string | undefined, tier: string | undefined;
  if (rest.endsWith("-lightning")) { speed = "ultrafast"; rest = rest.slice(0, -"-lightning".length); }
  else if (rest.endsWith("-priority")) { tier = "priority"; rest = rest.slice(0, -"-priority".length); }
  let thought: string | undefined;
  // xhigh must be tested before high — "-high" is a suffix of "-xhigh".
  for (const t of ["xhigh", "medium", "high", "low", "max"]) {
    if (rest.endsWith(`-${t}`)) { thought = t; rest = rest.slice(0, -(t.length + 1)); break; }
  }
  const candidates = tier === "priority"
    ? [`${rest}-priority`]
    : [rest, `${rest}-medium`, `${rest}-high`];
  for (const c of candidates) {
    if (acpModelUids.has(c)) return { base: c, thought, speed };
  }
  return null;
}
