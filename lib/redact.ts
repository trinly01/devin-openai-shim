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
 * the redactor holds back a tail the length of the longest token and only
 * emits text once it's provably token-free. flush() at stream end releases
 * the tail. Tokens never change mid-stream in practice.
 */
export function createStreamRedactor(tokens: string[]): { push(chunk: string): string; flush(): string } {
  if (!tokens.length) return { push: (c) => c, flush: () => "" };
  const holdback = Math.max(...tokens.map((t) => t.length)) + 2;
  let pending = "";
  return {
    push(chunk: string): string {
      pending += chunk;
      if (pending.length <= holdback) return "";
      const emit = pending.slice(0, pending.length - holdback);
      pending = pending.slice(pending.length - holdback);
      return redactText(emit, tokens);
    },
    flush(): string {
      const out = redactText(pending, tokens);
      pending = "";
      return out;
    },
  };
}
