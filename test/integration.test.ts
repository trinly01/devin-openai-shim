// test/integration.test.js — the ACP layer (lib/acp.js) against the fake CLI
// (test/fake-cli.mjs). Covers what the live e2e suite cannot: mid-turn
// cancellation, process death, refusal round-trips, config ordering — all
// deterministic, all token-free, all in seconds.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AcpClient } from "../lib/acp.ts";

// Prompt results carry dynamic fakeMeta observations — loose in tests.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rec = any;

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-cli.ts");

/** AcpClient wired to spawn the fake instead of the real binary. */
function fakeClient(extraFlags: string[] = []) {
  return new AcpClient(null, {
    spawn: (_args, opts) => spawn(process.execPath, [FAKE, ...extraFlags], opts as object) as never,
  });
}

async function newPromptableSession(client: AcpClient, cfg: { mode?: string; baseModel?: string; thought?: string; speed?: string } = {}) {
  const sid = await client.newSession({ mode: cfg.mode ?? "smart", baseModel: cfg.baseModel ?? null, thought: cfg.thought ?? null, speed: cfg.speed ?? null });
  return sid;
}

test("handshake: initialize before session/new (fake enforces -32600 otherwise)", async () => {
  const c = fakeClient();
  const sid = await newPromptableSession(c);
  assert.match(sid, /^fake-sess-/);
  c.dispose();
});

test("prompt: streamed chunks reassemble in order, thought stays separate", async () => {
  const c = fakeClient();
  const sid = await newPromptableSession(c);
  let text = "", thought = "";
  const r = (await c.prompt(sid, [{ type: "text", text: "hello world" }], (kind, t) => {
    if (kind === "thought") thought += t; else text += t;
  })) as Rec;
  assert.equal(text, "FAKE:hello world");
  assert.equal(thought, "fake-thought");
  assert.equal(r.stopReason, "end_turn");
  c.dispose();
});

test("prompt: real usage shape passes through incl. cached tokens", async () => {
  const c = fakeClient();
  const sid = await newPromptableSession(c);
  const r = (await c.prompt(sid, [{ type: "text", text: "hi" }], null)) as Rec;
  assert.equal(r.usage.inputTokens, 10);
  assert.equal(r.usage.cachedReadTokens, 3);
  c.dispose();
});

test("config ordering: model → thought_level → speed → mode, with clamping", async () => {
  const c = fakeClient();
  // thought 'low' is NOT in the fake's offered levels (medium/high/max) —
  // the shim must clamp to the nearest rank before sending.
  const sid = await newPromptableSession(c, { mode: "smart", baseModel: "swe-2-1-medium", thought: "low", speed: "ultrafast" });
  const r = (await c.prompt(sid, [{ type: "text", text: "x" }], null)) as Rec;
  assert.deepEqual(r.fakeMeta.setOrder, [
    "model=swe-2-1-medium",
    "thought_level=medium", // clamped from low
    "speed=ultrafast",
    "mode=smart",
  ]);
  c.dispose();
});

test("config: values outside the option list never reach the wire", async () => {
  const c = fakeClient();
  // 'banana' is not a speed — setOne must skip it silently rather than sink
  // the session with a -32602.
  const sid = await newPromptableSession(c, { speed: "banana" });
  const r = (await c.prompt(sid, [{ type: "text", text: "x" }], null)) as Rec;
  assert.ok(!r.fakeMeta.setOrder.some((e: string) => e.includes("banana")));
  c.dispose();
});

test("cancel: mid-turn cancellation resolves the prompt early", async () => {
  const c = fakeClient();
  const sid = await newPromptableSession(c);
  let chunks = 0;
  const ctrl: import("../lib/acp.ts").CancelHandle = {};
  const started = Date.now();
  const p = c.prompt(sid, [{ type: "text", text: "[[slow:60]] a fairly long reply to cancel mid-way through" }], () => chunks++, ctrl);
  // Let a couple of chunks land, then pull the plug server-side.
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(ctrl.cancel, "ctrl.cancel must be armed while the turn runs");
  ctrl.cancel();
  const r = (await p) as Rec;
  assert.equal(r.stopReason, "cancelled");
  assert.ok(Date.now() - started < 2000, "cancelled turn must end promptly, not run to completion");
  assert.equal(ctrl.cancel, null, "cancel handle disarmed after the turn");
  c.dispose();
});

test("read-only contract: agent-initiated fs requests are refused", async () => {
  const c = fakeClient();
  const sid = await newPromptableSession(c);
  const r = (await c.prompt(sid, [{ type: "text", text: "[[probe-refusal]] read my files" }], null)) as Rec;
  assert.ok(
    r.fakeMeta.refusalOutcome?.startsWith("error:"),
    `expected refusal, got: ${r.fakeMeta.refusalOutcome}`,
  );
  c.dispose();
});

test("process death: in-flight prompt rejects, client state resets", async () => {
  const c = fakeClient(["--die-on-prompt"]);
  const sid = await newPromptableSession(c);
  await assert.rejects(
    c.prompt(sid, [{ type: "text", text: "boom" }], null),
    /exited/,
  );
  assert.equal((c as Rec).proc, null, "dead process must be cleared so the next call respawns");
});

test("loadSession: true for live sessions, false for unknown ones", async () => {
  const c = fakeClient();
  const sid = await newPromptableSession(c);
  assert.equal(await c.loadSession(sid), true);
  assert.equal(await c.loadSession("fake-sess-999"), false);
  c.dispose();
});

test("model options capture: base list + image-support metadata", async () => {
  const c = fakeClient();
  await c.ensureModelOptions();
  assert.ok(c.modelOptions!.has("swe-2-high"));
  assert.equal(c.modelOptions!.get("swe-2-high")!.supportsImages, true);
  assert.equal(c.modelOptions!.get("swe-2-1-priority")!.supportsImages, false);
  c.dispose();
});

test("agent-type clients spawn with --agent-type after the acp subcommand", async () => {
  let captured: string[] = [];
  const c = new AcpClient(null, {
    agentType: "summarizer",
    spawn: (args, opts) => {
      captured = [...(args as string[])];
      return spawn(process.execPath, [FAKE], opts as object) as never;
    },
  });
  const sid = await newPromptableSession(c);
  assert.match(sid, /^fake-sess-/);
  const acpAt = captured.indexOf("acp");
  const typeAt = captured.indexOf("--agent-type");
  assert.ok(acpAt !== -1 && typeAt > acpAt, `--agent-type must follow the acp subcommand: ${captured.join(" ")}`);
  assert.equal(captured[typeAt + 1], "summarizer");
  // Type clients never pin --model — the harness selects its own.
  assert.equal(captured.includes("--model"), false);
  c.dispose();
});
