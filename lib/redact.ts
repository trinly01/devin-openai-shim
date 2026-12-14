// lib/redact.ts — output-side disclosure control. PURE.
//
// The privacy preamble is a soft, model-compliance layer — probabilistic by
// nature. This module is the hard complement: sensitive substrings (host
// username, profile paths, workspace path) are redacted from everything the
// shim returns, regardless of what the model decided to say. Redaction is
// destructive disclosure control — a false positive mangles text, a false
// negative leaks — so tokens are matched case-insensitively on any length,
// with a minimum length for bare tokens.

/** Replacement text for redacted sensitive material. */
export const REDACTED = "[redacted]";

/**
 * Build the sensitive-token list. Longest-first so overlapping tokens
 * (a path containing the username) redact in one pass. Anything shorter
 * than 4 chars is dropped — below that false-positive cost exceeds value.
 */
export function buildRedactionTokens(parts: (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of parts) {
    if (!p || p.length < 4) continue;
    const key = p.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out.sort((a, b) => b.length - a.length);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Redact all tokens from text, case-insensitively. Windows paths leak in
 * both slash directions, so each token also matches its slash-flipped twin.
 */
export function redactText(text: string, tokens: string[]): string {
  let out = text;
  for (const t of tokens) {
    for (const variant of new Set([t, t.replace(/\\/g, "/"), t.replace(/\//g, "\\")])) {
      out = out.replace(new RegExp(escapeRe(variant), "gi"), REDACTED);
    }
  }
  return out;
}

/**
 * Streaming redactor: sensitive strings can straddle chunk boundaries, so
 * emission must be holdback-based. The holdback is DYNAMIC — the longest
 * suffix of pending that is a proper prefix of any token variant — because
 * that suffix is the only text that can still grow into a token; everything
 * before it is provably token-free (complete tokens inside the emission are
 * rewritten by redactText, and no token can cross the boundary).
 *
 * A fixed-length holdback is NOT sufficient — it was the production leak:
 * a token straddling the emit boundary left a fragment in the emitted text
 * (no complete match for redactText) while the remainder flushed later,
 * and the fragments reassembled downstream into the full secret. Observed
 * live: contiguous "Trinm" in client output despite per-chunk redaction
 * working correctly. flush() at stream end redacts and releases the tail.
 */
export function createStreamRedactor(tokens: string[]): { push(chunk: string): string; flush(): string } {
  if (!tokens.length) return { push: (c) => c, flush: () => "" };
  // Lowercased slash-variant vocabulary, computed once: tokens leak in both
  // Windows and Unix slash directions and matching is case-insensitive.
  const variants = [...new Set(
    tokens.flatMap((t) => [t, t.replace(/\\/g, "/"), t.replace(/\//g, "\\")]),
  )].map((v) => v.toLowerCase());
  let pending = "";

  // Length of the longest suffix of `text` that is a proper prefix of some
  // token variant — i.e. text that could still grow into a full token.
  function inProgressLen(text: string): number {
    const lower = text.toLowerCase();
    let best = 0;
    for (const v of variants) {
      const maxLen = Math.min(v.length - 1, text.length);
      for (let len = maxLen; len > best; len--) {
        if (lower.endsWith(v.slice(0, len))) { best = len; break; }
      }
    }
    return best;
  }

  return {
    push(chunk: string): string {
      pending += chunk;
      const hb = inProgressLen(pending);
      const emit = pending.slice(0, pending.length - hb);
      pending = pending.slice(pending.length - hb);
      return redactText(emit, tokens);
    },
    flush(): string {
      const out = redactText(pending, tokens);
      pending = "";
      return out;
    },
  };
}
