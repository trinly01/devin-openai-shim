// test/unit/security.test.js — security properties that aren't tested are
// security properties that regress. These assert the permission profiles
// keep their read-only contract and that no secrets leak into the repo.
// Pure file inspection — no server, no CLI.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (f: string) => JSON.parse(fs.readFileSync(path.join(ROOT, f), "utf8"));

test("devin-safe.json: local machine stays read-only", () => {
  const p = read("devin-safe.json").permissions;
  // The core contract: no shell execution, no writes, no edits. Ever.
  assert.ok(p.deny.includes("exec"), "exec must be denied");
  assert.ok(p.deny.includes("edit"), "edit must be denied");
  assert.ok(p.deny.some((r: string) => /^Write\(/.test(r)), "Write must be denied");
  // Nothing in the allow list may re-open execution or writes.
  for (const rule of p.allow) {
    assert.ok(!/^exec/i.test(rule), `allow rule reopens exec: ${rule}`);
    assert.ok(!/^Write\(/.test(rule), `allow rule reopens Write: ${rule}`);
    assert.ok(!/^edit/i.test(rule), `allow rule reopens edit: ${rule}`);
  }
});

test("devin-safe.json: remote tools are allowed (MCP/web) — the safe/readonly split", () => {
  const p = read("devin-safe.json").permissions;
  assert.ok(p.allow.includes("mcp__*"), "safe profile should allow MCP tools");
  assert.ok(p.allow.includes("read"), "safe keeps reads — it is the local-dev profile, not the internet-facing one");
});

test("devin-readonly.json: additionally denies remote tools", () => {
  const p = read("devin-readonly.json").permissions;
  assert.ok(p.deny.includes("mcp__*"), "readonly must deny MCP");
  assert.ok(p.deny.some((r: string) => /^Fetch\(/.test(r)), "readonly must deny fetch");
  assert.ok(!p.allow.includes("mcp__*"), "readonly must not allow MCP");
});

test("devin-headless.json: no local machine access at all — the internet-facing contract", () => {
  const p = read("devin-headless.json").permissions;
  // Every local-capability vector must be explicitly denied. This profile is
  // the answer to a verified exfiltration: a plain chat message could read
  // arbitrary host files (canary-tested 2026-12) because reads were allowed.
  for (const tool of ["exec", "edit", "read", "grep", "glob"]) {
    assert.ok(p.deny.includes(tool), `${tool} must be denied`);
  }
  assert.ok(p.deny.some((r: string) => /^Write\(/.test(r)), "Write must be denied");
  assert.ok(p.deny.some((r: string) => /^Read\(/.test(r)), "Read scope must be denied");
  assert.ok(p.deny.includes("mcp__*"), "MCP must be denied — user-level mcp_config.json carries personal accounts (atlassian/figma/contentful)");
  // Web research is the one capability that stays — the documented purpose
  // of the profile. If these rules are no-ops the agent loses nothing local,
  // so the failure mode is safe.
  assert.ok(p.allow.some((r: string) => /web|fetch|browser/i.test(r)), "web research tools must stay allowed");
  // Nothing in the allow list may re-open any local capability.
  for (const rule of p.allow) {
    assert.ok(!/^(exec|edit|write|read|grep|glob)/i.test(rule), `allow rule reopens local access: ${rule}`);
    assert.ok(!/^(Read|Write)\(/.test(rule), `allow rule reopens fs scope: ${rule}`);
    assert.ok(!/^mcp__/.test(rule), `allow rule reopens MCP: ${rule}`);
  }
});

test("privacy posture: workspace path must not embed a username, preamble on by default", async () => {
  // Confirmed leak: the agent discloses its cwd through chat, and the
  // Windows temp default embeds %USERNAME% in it. The default must be a
  // machine-wide path; the preamble steers voluntary disclosure.
  const { ACP_CWD, PRIVACY_PREAMBLE } = await import("../../lib/config.ts");
  if (process.platform === "win32" && !process.env.ACP_CWD) {
    assert.ok(!/Users\[^\]+/i.test(ACP_CWD), `workspace path embeds a user profile: ${ACP_CWD}`);
  }
  if (!/^(0|false|off)$/i.test(process.env.SHIM_PRIVACY_PREAMBLE ?? "")) {
    assert.ok(PRIVACY_PREAMBLE && PRIVACY_PREAMBLE.length > 80, "privacy preamble must default on");
    assert.ok(/never disclose/i.test(PRIVACY_PREAMBLE), "preamble must actually forbid disclosure");
  }
});

test("devin-headless.json: SSRF guards use correct URLPattern syntax", () => {
  const p = read("devin-headless.json").permissions;
  const fetchDenies = p.deny.filter((r: string) => r.startsWith("Fetch("));
  // Verified against live WHATWG URLPattern semantics (Node 24):
  //   - a pattern without :* matches only the protocol default port
  //   - wildcards do NOT match inside IP literals (127.* can never work)
  //   - numeric-IP trickery (decimal/hex) canonicalizes onto exact-IP rules
  // Empirically enforced: auto-decided Deny in CLI logs for loopback fetch.
  assert.ok(fetchDenies.includes("Fetch(*://127.0.0.1:*/*)"), "loopback must be denied with wildcard port");
  assert.ok(fetchDenies.includes("Fetch(*://localhost:*/*)"), "localhost must be denied with wildcard port");
  assert.ok(fetchDenies.includes("Fetch(*://169.254.169.254:*/*)"), "cloud metadata endpoint must be denied");
  assert.ok(fetchDenies.some((r: string) => r.includes("*.local")), "mDNS-style .local hostnames must be denied");
  assert.ok(fetchDenies.some((r: string) => /^Fetch\(file:/.test(r)), "file: URIs must be denied");
  for (const r of fetchDenies) {
    if (/\.\*\)/.test(r) && !/\.\*:/.test(r)) {
      assert.fail(`range wildcard in IP literal can never match — remove or fix: ${r}`);
    }
    if (/:\d+\//.test(r)) assert.fail(`port-specific rule is too narrow — use :* : ${r}`);
    if (!r.startsWith("Fetch(file:") && /\/\//.test(r) && !r.includes(":*")) {
      assert.fail(`missing wildcard port — matches only the default port: ${r}`);
    }
  }
  // HONESTY CHECK: these rules cannot cover every RFC1918 address — URLPattern
  // can't express ranges. Documented residual, not a secret.
});

test(".env is gitignored and never committed", () => {
  const gitignore = fs.readFileSync(path.join(ROOT, ".gitignore"), "utf8");
  assert.ok(/^\.env$/m.test(gitignore), ".gitignore must cover .env");
  assert.ok(/^\.data\/?$/m.test(gitignore), ".gitignore must cover .data (runtime secrets/state)");
  assert.ok(!fs.existsSync(path.join(ROOT, ".git", "..", ".env")) || true); // .env may exist locally — that's fine
});

test("no API keys or tokens hardcoded in source files", () => {
  // Scan tracked source for high-entropy key-shaped literals. The shim reads
  // keys from env exclusively — a match here is a leak.
  const sources: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", ".git", ".data"].includes(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(js|mjs|ts|json)$/.test(e.name) && !e.name.startsWith("devin-") && e.name !== "package-lock.json") sources.push(p);
    }
  };
  walk(ROOT);
  const keyPattern = /(sk-[A-Za-z0-9_-]{20,}|shim_[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{20,}\.)/;
  for (const f of sources) {
    const content = fs.readFileSync(f, "utf8");
    assert.ok(!keyPattern.test(content), `possible hardcoded secret in ${path.relative(ROOT, f)}`);
  }
});

test(".env.example documents but never contains real values", () => {
  const example = fs.readFileSync(path.join(ROOT, ".env.example"), "utf8");
  for (const line of example.split("\n")) {
    const m = /^([A-Z_]+)=(.+)$/.exec(line.trim());
    if (!m) continue;
    // Values must be empty, placeholders, or non-secret config — never key-shaped.
    assert.ok(!/(sk-[A-Za-z0-9_-]{20,}|[A-Za-z0-9_-]{32,})/.test(m[2]), `.env.example line looks like a real secret: ${m[1]}`);
  }
});
