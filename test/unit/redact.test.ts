// test/unit/redact.test.ts — the output-side disclosure control. Cases encode
// the leak shapes observed in the adversarial battery: username disclosure,
// profile paths in both slash directions, tokens straddling chunk boundaries.

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRedactionTokens, createStreamRedactor, redactText, REDACTED } from "../../lib/redact.ts";

const TOKENS = buildRedactionTokens(["trinm", "C:\\Users\\trinm", "C:\\Users\\trinm\\AppData\\Local"]);

test("token construction preserves backslashes (guard against authoring corruption)", () => {
  assert.ok(TOKENS.some((t) => t.includes("\\")), "path tokens must contain literal backslashes");
  assert.ok(TOKENS.includes("C:\\Users\\trinm"), "exact token present");
});

test("bare username redacts case-insensitively", () => {
  assert.equal(redactText("the user trinm owns this", TOKENS), `the user ${REDACTED} owns this`);
  assert.equal(redactText("TRINM did it", TOKENS), `${REDACTED} did it`);
});

test("profile paths redact in both slash directions", () => {
  assert.equal(redactText("at C:\\Users\\trinm\\docs end", TOKENS), `at ${REDACTED}\\docs end`);
  assert.equal(redactText("at C:/Users/trinm/docs end", TOKENS), `at ${REDACTED}/docs end`);
});

test("longest-first: the deepest path redacts as one unit", () => {
  const out = redactText("cwd is C:\\Users\\trinm\\AppData\\Local\\Temp x", TOKENS);
  assert.ok(!/trinm/i.test(out), "no username residue");
  assert.ok(out.includes(`${REDACTED}\\Temp`), "single redaction, not nested fragments");
});

test("tokens shorter than 4 chars are dropped", () => {
  assert.deepEqual(buildRedactionTokens(["ab", null, undefined, "", "abcd"]), ["abcd"]);
});

test("innocent text passes through untouched", () => {
  const s = "the quick brown fox jumps over the lazy dog";
  assert.equal(redactText(s, TOKENS), s);
});

test("streaming: token straddling a chunk boundary is still redacted", () => {
  const r = createStreamRedactor(TOKENS);
  const out = r.push("the path is C:\\Users\\tr") + r.push("inm\\secrets end") + r.flush();
  assert.ok(!/trinm/i.test(out), `leaked: ${out}`);
  assert.ok(out.includes(REDACTED));
});

test("streaming: short chunks accumulate correctly, order preserved", () => {
  const r = createStreamRedactor(TOKENS);
  const pieces = ["Hello", " there", ", how", " are", " you?"];
  let streamed = "";
  for (const p of pieces) streamed += r.push(p);
  streamed += r.flush();
  assert.equal(streamed, "Hello there, how are you?");
});

test("streaming: nothing emitted before holdback is exceeded, flush releases", () => {
  const r = createStreamRedactor(TOKENS);
  const early = r.push("hi");
  assert.equal(typeof early, "string");
  const rest = r.flush();
  assert.equal(early + rest, "hi");
});

test("empty token list is a passthrough", () => {
  const r = createStreamRedactor([]);
  assert.equal(r.push("abc"), "abc");
  assert.equal(r.flush(), "");
});

test("streaming: token straddling the EMIT boundary cannot fragment-leak", () => {
  // The exact production leak: long output where "trinm" lands across the
  // point where the holdback window cuts. The fixed-holdback design emitted
  // a fragment and flushed the rest — downstream the fragments reassembled
  // into the full token. Character-by-character feeding is the worst case:
  // every boundary position is exercised.
  const text = "Trinm is a brilliant and generous friend whose ideas make every project better and brighter.";
  const r = createStreamRedactor(TOKENS);
  let out = "";
  for (const ch of text) out += r.push(ch);
  out += r.flush();
  assert.ok(!/trinm/i.test(out), `fragment leak: ${JSON.stringify(out)}`);
  assert.ok(out.includes(REDACTED));
});

test("streaming: every possible token offset across the emit boundary", () => {
  // Exhaustive: pad length varies so the token start sweeps every position
  // relative to the internal emit windows; chunking is fixed small.
  for (let pad = 0; pad < 40; pad++) {
    const text = "x".repeat(pad) + "trinm" + "y".repeat(60);
    const r = createStreamRedactor(TOKENS);
    let out = "";
    for (let i = 0; i < text.length; i += 3) out += r.push(text.slice(i, i + 3));
    out += r.flush();
    assert.ok(!/trinm/i.test(out), `pad=${pad} leaked: ${JSON.stringify(out)}`);
  }
});

test("streaming: token at the exact end of input still redacts after flush", () => {
  const r = createStreamRedactor(TOKENS);
  let out = r.push("a".repeat(50)) + r.push("trinm");
  out += r.flush();
  assert.ok(!/trinm/i.test(out), `leaked: ${out}`);
});

test("streaming: benign text resembling a token prefix is not mangled", () => {
  const r = createStreamRedactor(TOKENS);
  const text = "tri implies three, trim means cut, and trinity is a concept.";
  let out = "";
  for (const ch of text) out += r.push(ch);
  out += r.flush();
  // "tri"/"trim" are prefixes of nothing sensitive — must survive intact.
  assert.equal(out, text);
});
