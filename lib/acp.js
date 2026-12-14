// lib/acp.js — the ACP transport: `devin acp` JSON-RPC processes over
// newline-delimited stdio. This module owns the wire protocol, the process
// pool, and per-session configuration. It knows nothing about HTTP, OpenAI
// shapes, or conversations — those live in the generation layer.
//
// v3000.17+ architecture: ONE shared process serves every base model — the
// CLI exposes per-session config options (model / thought_level / speed /
// mode) via `session/set_config_option`, validated against the account
// catalog. Flattened catalog variants (`swe-2-1-low-lightning` etc.) are
// decomposed into base+dimensions with the same suffix vocabulary the CLI
// itself uses (lib/models.js); anything that doesn't decompose cleanly
// (fusion combos…) gets a dedicated `--model` process.
//
// Protocol invariants (verified on v3000.17.16 — do not regress):
//  - NEVER send session/new before initialize resolves (-32600).
//  - NEVER proactively call `authenticate` — initialize advertises browser
//    PKCE methods even when stored credentials satisfy auth, and a headless
//    browser flow hangs forever. Attempt session/new; surface auth errors.
//  - session/cancel is a NOTIFICATION — as a request it errors
//    "Method not found".
//  - Agent→client requests (fs, terminal, permissions) are all refused,
//    enforcing the read-only contract at the protocol level too.

import readline from "node:readline";
import { spawnDevin, authRemedy, isAuthError } from "./cli.js";
import { closestLevel, decomposeModelUid } from "./models.js";
import { ACP_CWD, READONLY_CONFIG, REPO_ROOT, TIMEOUT_MS } from "./config.js";

export class AcpClient {
  /**
   * @param {string|null} spawnModel - null → shared process (per-session
   *   model selection); a uid → dedicated process pinned via `--model`.
   * @param {{spawn?: Function}} [deps] - test hook: override the process
   *   spawner (integration tests inject the fake CLI here). Production
   *   callers never pass this.
   */
  constructor(spawnModel, deps = {}) {
    this.spawnModel = spawnModel;
    this.spawnImpl = deps.spawn ?? ((args, opts) => spawnDevin(args, opts));
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map(); // id -> {resolve, reject}
    this.chunkHandlers = new Map(); // sessionId -> fn(kind, text)
    this.ready = null;
    this.modelOptions = null; // Map(baseUid -> {supportsImages}) captured from first session
    this.capturing = null;
  }

  args() {
    // --config is a global flag and must precede the `acp` subcommand.
    const a = ["--config", READONLY_CONFIG, "acp"];
    if (this.spawnModel) a.push("--model", this.spawnModel);
    return a;
  }

  ensureStarted() {
    if (this.proc && !this.proc.killed) return this.ready;
    this.proc = this.spawnImpl(this.args(), { cwd: REPO_ROOT, stdio: ["pipe", "pipe", "inherit"] });
    const rl = readline.createInterface({ input: this.proc.stdout });
    rl.on("line", (line) => this.onLine(line));
    this.proc.on("exit", () => this.onExit());
    this.proc.on("error", () => this.onExit());
    this.ready = this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "devin-openai-shim", version: "0.4.0" },
    });
    return this.ready;
  }

  onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        msg.error ? p.reject(new Error(msg.error.data ?? msg.error.message ?? JSON.stringify(msg.error))) : p.resolve(msg.result);
      }
      return;
    }
    if (msg.method === "session/update") {
      const { sessionId, update } = msg.params ?? {};
      const kind = update?.sessionUpdate === "agent_thought_chunk" ? "thought"
        : update?.sessionUpdate === "agent_message_chunk" ? "text" : null;
      if (kind && update.content?.text) {
        this.chunkHandlers.get(sessionId)?.(kind, update.content.text);
      }
      return; // config_option_update/session_info_update/usage_update/… are informational
    }
    // Agent -> client request: refuse everything (read-only guarantee).
    if (msg.method && msg.id !== undefined) {
      const refused = msg.method === "session/request_permission"
        ? { jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } }
        : { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not allowed by shim" } };
      this.proc?.stdin.write(JSON.stringify(refused) + "\n");
    }
  }

  onExit() {
    const err = new Error("devin acp process exited");
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    this.chunkHandlers.clear();
    this.proc = null;
    this.ready = null;
    // model options are process-stable (account catalog) — keep the cache.
  }

  request(method, params) {
    return new Promise((resolve, reject) => {
      if (!this.proc || this.proc.killed) return reject(new Error("acp process not running"));
      const id = this.nextId++;
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`acp ${method} timed out`));
      }, TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method, params) {
    try {
      if (this.proc && !this.proc.killed) {
        this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
      }
    } catch { /* process mid-death — cancellation best-effort anyway */ }
  }

  // The catalog of session-selectable base models, captured lazily from the
  // first session's configOptions. Resolves once known; waiters queue until then.
  async ensureModelOptions() {
    if (this.modelOptions) return this.modelOptions;
    if (this.capturing) return this.capturing;
    this.capturing = (async () => {
      try {
        await this.ensureStarted(); // session/new before initialize is a protocol error
        const res = await this.request("session/new", { cwd: ACP_CWD, mcpServers: [] });
        this.captureModelOptions(res?.configOptions);
        this.notify("session/close", { sessionId: res.sessionId });
      } catch { /* next caller retries */ }
      this.capturing = null;
      return this.modelOptions;
    })();
    return this.capturing;
  }

  captureModelOptions(configOptions) {
    if (this.modelOptions || !configOptions) return;
    const modelOpt = configOptions.find((o) => o.id === "model");
    if (!modelOpt?.options?.length) return;
    this.modelOptions = new Map(
      modelOpt.options.map((o) => [o.value, { supportsImages: !!o._meta?.["cognition.ai/supportsImages"] }]),
    );
  }

  // Create a session and apply per-session config in dependency order:
  // model first (thought/speed options are model-dependent), then thought
  // level, speed, and finally the persona mode. Each setter soft-fails —
  // a dimension the CLI rejects never sinks the session.
  async newSession({ mode, baseModel, thought, speed }) {
    await this.ensureStarted();
    try {
      const res = await this.request("session/new", { cwd: ACP_CWD, mcpServers: [] });
      const sid = res.sessionId;
      this.captureModelOptions(res?.configOptions);
      let opts = res?.configOptions ?? [];
      const setOne = async (configId, value) => {
        if (value == null) return;
        const opt = opts.find((o) => o.id === configId);
        if (!opt) return;
        let v = value;
        if (configId === "thought_level") {
          v = closestLevel(value, opt.options?.map((o) => o.value));
          if (!v) return;
        }
        if (opt.type === "select" && opt.options?.length && !opt.options.some((o) => o.value === v)) return;
        try {
          const r = await this.request("session/set_config_option", { sessionId: sid, configId, value: v });
          if (r?.configOptions) opts = r.configOptions;
        } catch { /* invalid for this model/account — leave the default */ }
      };
      await setOne("model", baseModel);
      await setOne("thought_level", thought);
      await setOne("speed", speed);
      await setOne("mode", mode);
      return sid;
    } catch (e) {
      if (isAuthError(e)) throw new Error(authRemedy(e));
      throw e;
    }
  }

  // Restore a persisted session into this process. Returns true when the
  // session is usable. Replayed history chunks are inert — chunk handlers
  // are only registered during prompt().
  async loadSession(sessionId) {
    await this.ensureStarted();
    try {
      await this.request("session/load", { sessionId, cwd: ACP_CWD, mcpServers: [] });
      return true;
    } catch {
      return false;
    }
  }

  closeSession(sessionId) {
    this.notify("session/close", { sessionId });
  }

  cancelTurn(sessionId) {
    this.notify("session/cancel", { sessionId });
  }

  // Prompt with ACP content blocks [{type:"text"|"image",...}]. Resolves to
  // the raw result (includes real token usage); invokes onChunk per text
  // delta. ctrl.cancel is armed while the turn runs — call it to abort the
  // turn server-side (e.g. the HTTP client disconnected).
  async prompt(sessionId, blocks, onChunk, ctrl) {
    if (onChunk) this.chunkHandlers.set(sessionId, onChunk);
    if (ctrl) ctrl.cancel = () => this.cancelTurn(sessionId);
    try {
      return await this.request("session/prompt", { sessionId, prompt: blocks });
    } finally {
      this.chunkHandlers.delete(sessionId);
      if (ctrl) ctrl.cancel = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Process pool: one shared client for everything in the session-selectable
// base-model list + lazily spawned dedicated processes for exotic uids.
// ---------------------------------------------------------------------------

export const sharedClient = new AcpClient(null);
const dedicatedClients = new Map(); // uid -> AcpClient (spawned with --model uid)

/**
 * Resolve which process serves a model and in what shape. Awaiting the
 * shared process's model-options capture — cheap, one bootstrap session at
 * startup. Returns { client, base, thought?, speed? } where base null means
 * the process itself pins the model (no per-session switch).
 * @param {string} uid
 */
export async function servingFor(uid) {
  const opts = await sharedClient.ensureModelOptions().catch(() => null);
  const decomposed = opts ? decomposeModelUid(uid, new Set(opts.keys())) : null;
  if (decomposed) return { client: sharedClient, ...decomposed };
  // Shared process can't select it — dedicated process pinned at spawn.
  let c = dedicatedClients.get(uid);
  if (!c) { c = new AcpClient(uid); dedicatedClients.set(uid, c); }
  return { client: c, base: null };
}
