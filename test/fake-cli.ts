// test/fake-cli.mjs — a deterministic stand-in for `devin acp`, speaking
// newline-delimited JSON-RPC on stdio exactly as the real CLI does. It exists
// because the failure modes that matter (process death mid-turn, cancel
// mid-stream, refusal round-trips, ordering violations) cannot be elicited
// from the real CLI on demand — and because these tests must run in
// milliseconds with zero tokens.
//
// It is NOT a conformance simulator: it encodes only the behaviors the shim
// depends on, verified against the real CLI on v3000.17.16. When the real
// protocol drifts, the live e2e suite (ground truth) catches it — not this.
//
// Prompt scripting (embedded in prompt text):
//   [[probe-refusal]] — fake sends an fs/read_text_file request mid-turn and
//                       records the client's response in fakeMeta
//   [[slow:NNN]]      — pace chunks NNN ms apart (cancel tests need time)
//   [[die]]           — exit the process mid-prompt without responding
//
// Every session/prompt result carries `fakeMeta` — observations the shim
// can't otherwise see (config-set ordering, refusal outcomes). Tests assert
// on it through the real AcpClient.prompt() return value.

import readline from "node:readline";

const DIE_ON_PROMPT = process.argv.includes("--die-on-prompt");

const MODEL_OPTIONS = [
  { value: "swe-2-high", label: "SWE-2 High", _meta: { "cognition.ai/supportsImages": true } },
  { value: "swe-2-1-medium", label: "SWE-2.1 Medium", _meta: { "cognition.ai/supportsImages": true } },
  { value: "swe-2-1-priority", label: "SWE-2.1 Priority", _meta: {} },
];

function configOptions() {
  return [
    { id: "model", type: "select", options: MODEL_OPTIONS, currentValue: "swe-2-high" },
    { id: "thought_level", type: "select", options: ["medium", "high", "max"].map((v) => ({ value: v })), currentValue: "high" },
    { id: "speed", type: "select", options: ["standard", "ultrafast"].map((v) => ({ value: v })), currentValue: "standard" },
    { id: "mode", type: "select", options: ["smart", "ask", "plan"].map((v) => ({ value: v })), currentValue: "smart" },
  ];
}

// The fake speaks dynamic JSON-RPC — loose records are the honest type here.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rec = any;

const sessions = new Map<string, Rec>(); // sid -> { config, setOrder, prompts }
let initialized = false;
let nextSid = 1;
const inFlight = new Map<string, Rec>(); // sid -> { timers, respond }

const send = (msg: Rec) => process.stdout.write(JSON.stringify(msg) + "\n");
const respond = (id: number, result: Rec) => send({ jsonrpc: "2.0", id, result });
const respondError = (id: number, code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } });

function lastPromptText(blocks: Rec[]): string {
  const texts = (blocks ?? []).filter((b) => b.type === "text").map((b) => b.text);
  return texts.join("\n");
}

function streamReply(sid: string, text: string, paceMs: number, onDone: () => void) {
  // One thought chunk, then the reply in ~8-char pieces, as session/update
  // notifications — the exact kinds the shim consumes. Completion chains off
  // the LAST chunk (never a parallel timer) so ordering is guaranteed:
  // chunks always precede the prompt result, as in the real CLI.
  const timers = [];
  send({
    jsonrpc: "2.0", method: "session/update",
    params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "fake-thought" } } },
  });
  const pieces: string[] = [];
  for (let i = 0; i < text.length; i += 8) pieces.push(text.slice(i, i + 8));
  let at = 0;
  const step = () => {
    if (at >= pieces.length) return;
    send({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: pieces[at++] } } },
    });
    if (at < pieces.length) timers.push(setTimeout(step, paceMs));
    else timers.push(setTimeout(onDone, 2));
  };
  if (pieces.length) timers.push(setTimeout(step, 5));
  else timers.push(setTimeout(onDone, 5));
  return { timers };
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  // Notifications (no id): session/cancel is the one the shim sends.
  if (msg.id === undefined && msg.method) {
    if (msg.method === "session/cancel") {
      const sid = msg.params?.sessionId;
      const flight = inFlight.get(sid);
      if (flight) {
        for (const t of flight.timers) clearTimeout(t);
        inFlight.delete(sid);
        flight.respond({ stopReason: "cancelled", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } });
      }
    }
    return; // session/close etc. — accepted silently
  }

  const { id, method, params } = msg;
  switch (method) {
    case "initialize":
      initialized = true;
      return respond(id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: false, embeddedContext: true } },
        authMethods: [],
      });

    case "session/new": {
      if (!initialized) return respondError(id, -32600, "Invalid request"); // real CLI behavior — ordering matters
      const sid = `fake-sess-${nextSid++}`;
      sessions.set(sid, { config: {}, setOrder: [] });
      return respond(id, { sessionId: sid, modes: { currentMode: "smart" }, configOptions: configOptions() });
    }

    case "session/set_config_option": {
      const s = sessions.get(params?.sessionId);
      if (!s) return respondError(id, -32602, "unknown session");
      const opt = configOptions().find((o) => o.id === params.configId);
      if (!opt) return respondError(id, -32602, `unknown config option '${params.configId}'`);
      if (!opt.options.some((o) => o.value === params.value)) {
        return respondError(id, -32602, `invalid value '${params.value}' for '${params.configId}'`);
      }
      s.config[params.configId] = params.value;
      s.setOrder.push(`${params.configId}=${params.value}`);
      return respond(id, { configOptions: configOptions() });
    }

    case "session/load": {
      if (!sessions.has(params?.sessionId)) return respondError(id, -32602, "session not found");
      return respond(id, { modes: { currentMode: "smart" }, configOptions: configOptions() });
    }

    case "session/prompt": {
      const sid = params?.sessionId;
      const s = sessions.get(sid);
      if (!s) return respondError(id, -32602, "unknown session");
      const text = lastPromptText(params?.prompt);

      if (DIE_ON_PROMPT || text.includes("[[die]]")) {
        // A couple of chunks, then death — the response never comes.
        send({
          jsonrpc: "2.0", method: "session/update",
          params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } } },
        });
        setTimeout(() => process.exit(1), 20);
        return;
      }

      const pace = Number(/^\[\[slow:(\d+)\]\]/m.exec(text)?.[1] ?? 2);
      const replyText = `FAKE:${text.replace(/\[\[[^\]]*\]\]/g, "").slice(0, 200)}`;

      // Exactly one response ever goes out per prompt — cancel, completion,
      // and probe-resolution all race through this guard.
      let responded = false;
      const finish = (result: Rec) => {
        if (responded) return;
        responded = true;
        inFlight.delete(sid);
        respond(id, result);
      };
      const meta = { setOrder: [...s.setOrder], config: { ...s.config } };
      const complete = (extra = {}) => finish({
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cachedReadTokens: 3 },
        fakeMeta: { ...meta, ...extra },
      });

      const wantsProbe = text.includes("[[probe-refusal]]");
      const { timers } = streamReply(sid, replyText, pace, () => {
        if (wantsProbe) {
          // Act like the agent asking the client to read a file — the shim's
          // read-only contract must refuse. We observe the response and embed
          // it in fakeMeta. Fallback timer: a client that never answers the
          // probe still gets its prompt result.
          const probeId = `probe-${sid}`;
          pendingProbes.set(probeId, (outcome: Rec) => complete({ refusalOutcome: outcome }));
          send({ jsonrpc: "2.0", id: probeId, method: "fs/read_text_file", params: { path: "/etc/passwd" } });
          timers.push(setTimeout(() => {
            if (pendingProbes.delete(probeId)) complete({ refusalOutcome: "unanswered" });
          }, 2000));
        } else {
          complete();
        }
      });
      inFlight.set(sid, { timers, respond: (r: Rec) => finish(r) });
      return;
    }

    default:
      // Response messages (id + result/error, no method) are not requests —
      // JSON-RPC never answers a response.
      if (!method) return;
      return respondError(id, -32601, "Method not found");
  }
});

// Probe-response correlation: fs/read_text_file answers come back as
// {id: "probe-...", result|error} messages, handled in this second listener.
const pendingProbes = new Map();
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && typeof msg.id === "string" && msg.id.startsWith("probe-")) {
    const resolve = pendingProbes.get(msg.id);
    if (resolve) {
      pendingProbes.delete(msg.id);
      resolve(msg.error ? `error:${msg.error.message}` : `result:${JSON.stringify(msg.result ?? null)}`);
    }
  }
});
