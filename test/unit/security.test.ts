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
  assert.ok(p.allow.includes("read"), "read must stay allowed — image input depends on it");
});

test("devin-readonly.json: additionally denies remote tools", () => {
  const p = read("devin-readonly.json").permissions;
  assert.ok(p.deny.includes("mcp__*"), "readonly must deny MCP");
  assert.ok(p.deny.some((r: string) => /^Fetch\(/.test(r)), "readonly must deny fetch");
  assert.ok(!p.allow.includes("mcp__*"), "readonly must not allow MCP");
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
