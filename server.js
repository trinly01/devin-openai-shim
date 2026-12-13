import Fastify from "fastify";
import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Locate the Devin CLI binary. Order:
//   1. DEVIN_BIN env override (absolute path or bare command name)
//   2. Windows: the CLI bundled inside Devin Desktop, resolved via
//      %LOCALAPPDATA% so it works under any user profile
//   3. `devin` on PATH (standalone install; the macOS/Linux default)
// Resolution runs once at startup so a missing CLI fails fast with a clear
// message instead of surfacing as `spawn … ENOENT` on the first request.
function findOnPath(exe) {
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat"] : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, exe + ext);
      try {
        fs.accessSync(p, fs.constants.X_OK);
        return p;
      } catch {}
    }
  }
  return null;
}

function resolveDevinBin() {
  const override = process.env.DEVIN_BIN?.trim();
  if (override) {
    // Explicit path: must exist. Bare name: resolve against PATH.
    if (/[/\\]/.test(override)) return fs.existsSync(override) ? override : null;
    return findOnPath(override);
  }
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    const bundled = path.join(
      localAppData, "Programs", "Devin", "resources", "app",
      "extensions", "windsurf", "devin", "bin", "devin.exe",
    );
    if (fs.existsSync(bundled)) return bundled;
  }
  return findOnPath("devin");
}

const DEVIN_BIN = resolveDevinBin();
if (!DEVIN_BIN) {
  console.error(
    "[devin-shim] FATAL: Devin CLI not found. Install Devin Desktop or the " +
      "standalone CLI, run `devin auth login`, or set DEVIN_BIN in .env to the binary path.",
  );
  process.exit(1);
}
// Windows cannot spawn .cmd/.bat shims without a shell — only applies if PATH
// resolution landed on a wrapper rather than devin.exe itself.
const DEVIN_NEEDS_SHELL =
  process.platform === "win32" && [".cmd", ".bat"].includes(path.extname(DEVIN_BIN).toLowerCase());
console.log(`[devin-shim] Devin CLI: ${DEVIN_BIN}${DEVIN_NEEDS_SHELL ? " (via shell)" : ""}`);
const DEVIN_MODEL = process.env.DEVIN_MODEL ?? "swe-2-high";
// SHIM_CONFIG selects the permission profile passed via --config:
//   safe     — local machine read-only; MCP tools allowed (default)
//   readonly — additionally denies mcp__* (no remote actions at all)
const SHIM_CONFIG = process.env.SHIM_CONFIG ?? "safe";
// The CLI treats --config as its user config file and writes state back
// into it (org id, shell setup, theme — observed on v3000.17). The repo's
// permission profiles must stay pristine, so the shim hands the CLI a
// disposable copy under .data/ (gitignored), recopied at every startup.
const PROFILE_SRC = path.join(__dirname, `devin-${SHIM_CONFIG === "readonly" ? "readonly" : "safe"}.json`);
const READONLY_CONFIG = path.join(__dirname, ".data", `devin-${SHIM_CONFIG === "readonly" ? "readonly" : "safe"}.runtime.json`);
try {
  fs.mkdirSync(path.join(__dirname, ".data"), { recursive: true });
  fs.copyFileSync(PROFILE_SRC, READONLY_CONFIG);
} catch (e) {
  console.error(`[devin-shim] FATAL: cannot stage permission profile ${PROFILE_SRC}: ${e.message}`);
  process.exit(1);
}
const TRANSPORT = process.env.TRANSPORT ?? "acp"; // "acp" | "print"
const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? "127.0.0.1";
// SHIM_API_KEY accepts one or more keys, comma-separated; each entry may be
// "name:key" (name becomes the access-log identity) or a bare "key" (identity
// = first 6 chars). Alternatively, one key per env line via
// SHIM_API_KEY_<NAME>=<secret>. Both forms combine. Keys are never logged.
const API_KEYS = new Map(); // secret -> label
for (const e of (process.env.SHIM_API_KEY ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
  const i = e.indexOf(":");
  if (i > 0) API_KEYS.set(e.slice(i + 1), e.slice(0, i));
  else API_KEYS.set(e, `key:${e.slice(0, 6)}…`);
}
for (const [k, v] of Object.entries(process.env)) {
  const m = /^SHIM_API_KEY_([A-Za-z0-9_-]+)$/.exec(k);
  if (m && v.trim()) API_KEYS.set(v.trim(), m[1].toLowerCase());
}
const API_KEY = API_KEYS.size ? "set" : null; // truthy gate; real keys live in the map
const TIMEOUT_MS = Number(process.env.DEVIN_TIMEOUT_MS ?? 8 * 60 * 1000);
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT ?? 2);
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS ?? 30 * 60 * 1000);
// Workspace root handed to sessions and the agent's persona. Defaults keep
// the shim a plain assistant: neutral cwd (not the repo) + "ask" mode.
const ACP_CWD = process.env.ACP_CWD ?? path.join(os.tmpdir(), "devin-shim-workspace");
const ACP_MODE = process.env.ACP_MODE ?? "smart"; // "ask" = Q&A only (no tools)
// Persona used when the client declares its own function tools (OpenClaw,
// Directus AI, etc.). Those clients execute calls themselves, so the agent's
// built-in tools only cause narration/failed attempts — "ask" strips them.
const ACP_TOOLS_MODE = process.env.ACP_TOOLS_MODE ?? "ask";

const MODEL = { id: DEVIN_MODEL, object: "model", created: 0, owned_by: "cognition" };

// ACP_BACKEND is set inside Devin Desktop sessions; if the spawned CLI sees it
// it ignores the on-disk credentials and demands ACP-host auth instead.
const CHILD_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => k !== "ACP_BACKEND"),
);

// ---------------------------------------------------------------------------
// Concurrency limiter (print transport) / prompt serialization
// ---------------------------------------------------------------------------

let running = 0;
const queue = [];
function withSlot(fn) {
  return new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    drain();
  });
}
function drain() {
  while (running < MAX_CONCURRENT && queue.length) {
    const job = queue.shift();
    running++;
    job.fn().then(job.resolve, job.reject).finally(() => {
      running--;
      drain();
    });
  }
}

// ---------------------------------------------------------------------------
// Prompt helpers
// ---------------------------------------------------------------------------

function flattenMessages(messages) {
  return messages
    .map((m) => {
      const content = Array.isArray(m.content)
        ? m.content.filter((p) => p.type === "text").map((p) => p.text).join("\n")
        : m.content ?? "";
      if (m.role === "assistant" && m.tool_calls?.length) {
        const calls = m.tool_calls
          .map((t) => `${t.function.name}(${t.function.arguments})`)
          .join(", ");
        return `ASSISTANT: ${content} [tool_calls: ${calls}]`;
      }
      const prefix = { system: "SYSTEM", user: "USER", assistant: "ASSISTANT", tool: "TOOL" }[m.role] ?? m.role.toUpperCase();
      return `${prefix}: ${content}`;
    })
    .join("\n\n");
}

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      const c = messages[i].content;
      return Array.isArray(c)
        ? c.filter((p) => p.type === "text").map((p) => p.text).join("\n")
        : c ?? "";
    }
  }
  return "";
}

// ---------------------------------------------------------------------------
// Multimodal: OpenAI content parts -> ACP prompt content blocks.
// `image_url` parts become {type:"image", data, mimeType} (data: URLs decode
// directly; http(s) URLs are fetched shim-side, 15s/20MB caps). `file` parts
// with text/* data decode inline as text. Anything else is dropped.
// ---------------------------------------------------------------------------

async function resolveImageUrl(url) {
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(url);
  if (m) return { data: m[2], mimeType: m[1] };
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`image fetch failed: HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 20 * 1024 * 1024) throw new Error("image exceeds 20MB");
  return { data: buf.toString("base64"), mimeType: (r.headers.get("content-type") ?? "image/png").split(";")[0] };
}

async function messageToBlocks(m) {
  const prefix = { system: "SYSTEM", user: "USER", assistant: "ASSISTANT", tool: "TOOL" }[m.role] ?? m.role.toUpperCase();
  const calls = m.role === "assistant" && m.tool_calls?.length
    ? ` [tool_calls: ${m.tool_calls.map((t) => `${t.function.name}(${t.function.arguments})`).join(", ")}]`
    : "";
  if (typeof m.content === "string" || m.content == null) {
    return [{ type: "text", text: `${prefix}: ${m.content ?? ""}${calls}` }];
  }
  const blocks = [];
  let first = true;
  const head = () => (first ? `${prefix}: ` : "");
  for (const p of m.content) {
    if (p.type === "text" && p.text) {
      blocks.push({ type: "text", text: `${head()}${p.text}${calls}` });
      first = false;
    } else if (p.type === "image_url" && p.image_url?.url) {
      const img = await resolveImageUrl(p.image_url.url);
      if (first) { blocks.push({ type: "text", text: `${prefix}:${calls}` }); first = false; }
      blocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
    } else if (p.type === "file" && p.file?.file_data) {
      const dm = /^data:([^;,]+);base64,(.+)$/s.exec(p.file.file_data);
      const txt = dm ? Buffer.from(dm[2], "base64").toString("utf8") : null;
      if (txt) {
        blocks.push({ type: "text", text: `${head()}[file ${p.file.filename ?? "attachment"}]:\n${txt}` });
        first = false;
      }
    }
  }
  if (!blocks.length) blocks.push({ type: "text", text: `${prefix}:${calls}` });
  return blocks;
}

async function messagesToBlocks(messages) {
  const out = [];
  for (const m of messages) out.push(...await messageToBlocks(m));
  return out;
}

async function lastUserBlocks(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") return messageToBlocks(messages[i]);
  }
  return null;
}

// ACP prompt result usage -> OpenAI chat usage. Fields pass through with
// real counts (incl. cached) when the transport reports them.
function realUsage(u, estPrompt, estCompletion) {
  if (!u) {
    return { prompt_tokens: estPrompt, completion_tokens: estCompletion, total_tokens: estPrompt + estCompletion, estimated: true };
  }
  return {
    prompt_tokens: u.inputTokens,
    completion_tokens: u.outputTokens,
    total_tokens: u.totalTokens,
    ...(u.cachedReadTokens ? { prompt_tokens_details: { cached_tokens: u.cachedReadTokens } } : {}),
  };
}

// Emulated function calling: describe tools in the prompt, ask for a JSON
// tool_call object, map it back to OpenAI shape.
function toolsPreamble(tools, toolChoice) {
  const specs = tools
    .filter((t) => t.type === "function")
    .map((t) => JSON.stringify(t.function))
    .join("\n");
  const forced = typeof toolChoice === "object" ? toolChoice?.function?.name : null;
  const mode = forced
    ? `must call the function "${forced}" and only it. You`
    : toolChoice === "required" ? "must" : toolChoice === "none" ? "must NOT" : "may, if needed,";
  return [
    `You ${mode} call a function. Available functions:`,
    specs,
    `To call a function, respond with ONLY this JSON object and nothing else:`,
    `{"tool_call": {"name": "<function_name>", "arguments": <json object>}}`,
    `Do not narrate or explain a plan first, and do not attempt to perform the action yourself — the calling application executes it when you emit the JSON.`,
    `If you do not call a function, respond normally.`,
    ``,
  ].join("\n");
}

function parseToolCall(text, tools) {
  const m = text.match(/\{\s*"tool_call"\s*:\s*\{[\s\S]*\}\s*\}/);
  if (!m) return null;
  try {
    const { tool_call } = JSON.parse(m[0]);
    const valid = tools?.some((t) => t.function?.name === tool_call.name);
    return {
      id: `call_${crypto.randomBytes(12).toString("hex")}`,
      type: "function",
      index: 0, // required by strict OpenAI clients in streamed deltas
      function: {
        name: valid ? tool_call.name : tool_call.name, // pass through; hallucinated names still surface
        arguments: typeof tool_call.arguments === "string" ? tool_call.arguments : JSON.stringify(tool_call.arguments ?? {}),
      },
    };
  } catch {
    return null;
  }
}

function applyPostHoc(text, { stop, max_tokens, max_completion_tokens }) {
  const cap = max_tokens ?? max_completion_tokens;
  let out = text;
  for (const s of [].concat(stop ?? [])) {
    if (s) {
      const i = out.indexOf(s);
      if (i !== -1) out = out.slice(0, i);
    }
  }
  if (cap) {
    // rough token cap: ~4 chars/token
    out = out.slice(0, cap * 4);
  }
  return out;
}

const estimateTokens = (s) => Math.ceil((s ?? "").length / 4);

// ---------------------------------------------------------------------------
// Auth recovery: when a spawned CLI reports "Not logged in", pop a real
// console window running `devin auth login` on the user's desktop. The login
// flow is interactive (browser PKCE or manual token) and needs a TTY — it
// cannot be driven headlessly — so the window is the honest handoff.
// Debounced so a burst of failing requests opens a single window.
// Disable with DEVIN_AUTO_LOGIN=0.
// ---------------------------------------------------------------------------
const AUTO_LOGIN = !/^(0|false|off)$/i.test(process.env.DEVIN_AUTO_LOGIN ?? "");
const AUTH_LOGIN_DEBOUNCE_MS = 60_000;
let lastLoginLaunch = 0;

const isAuthError = (e) =>
  /not logged in|auth(entication)? (required|failed|error)|\bunauthorized\b/i.test(e?.message ?? String(e));

function triggerAuthLogin() {
  if (!AUTO_LOGIN) return false;
  const now = Date.now();
  if (now - lastLoginLaunch < AUTH_LOGIN_DEBOUNCE_MS) return false;
  lastLoginLaunch = now;
  if (process.platform !== "win32") {
    console.warn("[devin-shim] auth required — run `devin auth login` in a terminal");
    return false;
  }
  // start "<title>" opens a real console window; cmd /k keeps it open so the
  // user sees the outcome. Inner doubled quotes survive cmd's quote stripping.
  spawn(
    `start "Devin Login" cmd /k ""${DEVIN_BIN}" auth login"`,
    { shell: true, detached: true, stdio: "ignore", windowsHide: true, env: CHILD_ENV },
  ).unref();
  console.log("[devin-shim] auth failure — launched `devin auth login` window");
  return true;
}

// Annotate the surfaced error and kick the login window when appropriate.
function authRemedy(e) {
  return triggerAuthLogin()
    ? `${e.message} — login window launched; complete it, then retry`
    : e.message;
}

// ---------------------------------------------------------------------------
// Print transport: spawn `devin -p` per call. Stateless, no streaming.
// The prompt is piped on stdin (CLI ≥ v3000.16.11 reads piped stdin when no
// prompt argument is given) — this sidesteps the Windows 32k command-line
// length limit that long transcripts would otherwise hit.
// ---------------------------------------------------------------------------

function runDevinPrint(prompt, model = DEVIN_MODEL) {
  return withSlot(
    () =>
      new Promise((resolve, reject) => {
        const args = [
          "-p",
          "--model", model,
          "--config", READONLY_CONFIG,
          "--respect-workspace-trust", "false",
        ];
        const child = spawn(DEVIN_BIN, args, { cwd: __dirname, windowsHide: true, env: CHILD_ENV, shell: DEVIN_NEEDS_SHELL });
        let out = "", err = "";
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error(`devin timed out after ${TIMEOUT_MS}ms`));
        }, TIMEOUT_MS);
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err += d));
        child.on("error", (e) => { clearTimeout(timer); reject(e); });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (code === 0) resolve(out.trim());
          else {
            const e = new Error(`devin exited ${code}: ${err.trim() || out.trim()}`);
            reject(isAuthError(e) ? new Error(authRemedy(e)) : e);
          }
        });
        child.stdin.on("error", () => {}); // EPIPE if the child exits early — close event reports it
        child.stdin.end(prompt);
      }),
  );
}

// ---------------------------------------------------------------------------
// ACP transport: `devin acp` JSON-RPC processes over newline-delimited stdio.
//
// v3000.17+ architecture: ONE shared process serves every base model — the
// CLI exposes per-session config options (model / thought_level / speed /
// mode) via `session/set_config_option`, validated against the account
// catalog. Flattened catalog variants (`swe-2-1-low-lightning` etc.) are
// decomposed into base+dimensions with the same suffix vocabulary the CLI
// itself uses; anything that doesn't decompose cleanly (fusion combos…) gets
// a dedicated `--model` process, matching the pre-v3000.17 behavior.
//
// Agent->client requests (fs, terminal, permissions) are all refused, which
// enforces the read-only contract at the protocol level too.
// ---------------------------------------------------------------------------

// Thought-level ranking used for clamping a requested level onto whatever a
// model actually offers. Ordering inferred from the catalog's own ordering.
const THOUGHT_RANK = ["low", "medium", "high", "xhigh", "max"];
function closestLevel(want, available) {
  if (!available?.length) return want;
  if (available.includes(want)) return want;
  const wr = THOUGHT_RANK.indexOf(want);
  if (wr === -1) return null;
  let best = null, bestDist = Infinity;
  for (const a of available) {
    const ar = THOUGHT_RANK.indexOf(a);
    if (ar === -1) continue;
    const d = Math.abs(ar - wr);
    if (d < bestDist) { bestDist = d; best = a; }
  }
  return best;
}

// Map OpenAI reasoning_effort onto the CLI's thought-level vocabulary.
function effortToThought(effort) {
  if (!effort || effort === "auto") return null;
  const e = String(effort).toLowerCase();
  if (["none", "minimal", "low"].includes(e)) return "low";
  if (e === "medium") return "medium";
  if (e === "high") return "high";
  if (e === "xhigh") return "xhigh";
  if (e === "max") return "max";
  return null;
}

class AcpClient {
  constructor(spawnModel) {
    this.spawnModel = spawnModel; // null → shared process (per-session model selection)
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map(); // id -> {resolve, reject}
    this.chunkHandlers = new Map(); // sessionId -> fn(kind, text)
    this.ready = null;
    this.modelOptions = null; // Map(baseUid -> {supportsImages}) captured from first session
    this.modelOptionsWaiters = [];
  }

  args() {
    const a = ["--config", READONLY_CONFIG, "acp"];
    if (this.spawnModel) a.push("--model", this.spawnModel);
    return a;
  }

  ensureStarted() {
    if (this.proc && !this.proc.killed) return this.ready;
    this.proc = spawn(
      DEVIN_BIN,
      this.args(),
      { cwd: __dirname, windowsHide: true, stdio: ["pipe", "pipe", "inherit"], env: CHILD_ENV, shell: DEVIN_NEEDS_SHELL },
    );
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
      clientInfo: { name: "devin-openai-shim", version: "0.3.0" },
    });
    // NOTE: never proactively call `authenticate` — the agent advertises
    // browser PKCE methods even when stored credentials satisfy auth, and a
    // headless browser flow hangs forever, blocking every request. If the
    // backend genuinely needs auth, session/new fails and we surface it.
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
          v = closestLevel(value, opt.options?.map((o) => o.value)) ;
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

  // Prompt with ACP content blocks [{type:"text"|"image",...}]. Resolves to the
  // raw result (includes real token usage); invokes onChunk per text delta.
  // ctrl.cancel is armed while the turn runs — call it to abort the turn
  // server-side (e.g. the HTTP client disconnected).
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

// Decompose a catalog model uid into the shared-process serving shape:
// { base, thought?, speed? } where base is directly selectable per session.
// Returns null when the uid doesn't fit the CLI's own suffix vocabulary
// (the same decomposition the CLI applies to `--model` at spawn, verified on
// v3000.17.16: `swe-2-1-low-lightning` → base swe-2-1-medium + low + ultrafast,
// `swe-2-1-max-priority` → base swe-2-1-priority + max).
function decomposeModelUid(uid, acpModelUids) {
  if (!acpModelUids?.size) return acpModelUids ? null : { base: uid }; // no catalog yet: optimistic
  if (acpModelUids.has(uid)) return { base: uid };
  let rest = uid, speed, tier;
  if (rest.endsWith("-lightning")) { speed = "ultrafast"; rest = rest.slice(0, -"-lightning".length); }
  else if (rest.endsWith("-priority")) { tier = "priority"; rest = rest.slice(0, -"-priority".length); }
  let thought;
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

// Shared process for everything in the session-selectable base-model list +
// lazily spawned dedicated processes for exotic flattened variants.
const sharedClient = new AcpClient(null);
const dedicatedClients = new Map(); // uid -> AcpClient (spawned with --model uid)

// Resolve which process serves a model and in what shape. Awaiting the shared
// process's model-options capture — cheap, one bootstrap session at startup.
async function servingFor(uid) {
  const opts = await sharedClient.ensureModelOptions().catch(() => null);
  const decomposed = opts ? decomposeModelUid(uid, new Set(opts.keys())) : null;
  if (decomposed) return { client: sharedClient, ...decomposed };
  // Shared process can't select it — dedicated process pinned at spawn.
  let c = dedicatedClients.get(uid);
  if (!c) { c = new AcpClient(uid); dedicatedClients.set(uid, c); }
  return { client: c, base: null }; // base null → --model pins it, no per-session model switch
}

// ---------------------------------------------------------------------------
// Catalog + model resolution
// ---------------------------------------------------------------------------

const CATALOG_TTL_MS = 5 * 60 * 1000;
let catalogCache = null; // { at, data, stale }

function runModelsList() {
  return new Promise((resolve, reject) => {
    const child = spawn(DEVIN_BIN, ["models", "list", "--format", "json"], {
      cwd: __dirname, windowsHide: true, env: CHILD_ENV, shell: DEVIN_NEEDS_SHELL,
    });
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("models list timed out")); }, 30_000);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const e = new Error(err.trim() || `devin models list exited ${code}`);
        return reject(isAuthError(e) ? new Error(authRemedy(e)) : e);
      }
      try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
    });
  });
}

async function getCatalog() {
  if (catalogCache && Date.now() - catalogCache.at <= CATALOG_TTL_MS) return catalogCache;
  try {
    catalogCache = { at: Date.now(), data: await runModelsList(), stale: false };
  } catch (e) {
    if (catalogCache) { catalogCache.stale = true; return catalogCache; }
    throw e;
  }
  return catalogCache;
}

// Request `model` -> a servable model id. Any model in the account catalog is
// accepted; unknown ids are a 404. When the catalog itself is unreachable
// only DEVIN_MODEL is servable — it's the one model whose existence doesn't
// depend on a successful models list.
async function resolveModel(requested) {
  if (!requested || requested === DEVIN_MODEL) return { model: requested || DEVIN_MODEL };
  try {
    const { data } = await getCatalog();
    for (const fam of data.families ?? [])
      for (const v of fam.variants ?? [])
        if (v.model_uid === requested) return { model: requested };
    return { error: `model '${requested}' not found — see GET /v1/catalog for available models (default '${DEVIN_MODEL}')` };
  } catch {
    return { error: `model '${requested}' can't be verified (catalog unavailable); only '${DEVIN_MODEL}' is servable` };
  }
}

// ---------------------------------------------------------------------------
// Conversation sessions: convKey -> ACP session, serialized per conversation,
// persisted to disk so multi-turn continuity survives shim restarts (the CLI
// keeps sessions in its own daemon-backed store — `session/load` restores
// them into any later acp process).
// ---------------------------------------------------------------------------

const DATA_DIR = path.join(__dirname, ".data");
const FILES_DIR = path.join(DATA_DIR, "files");
const IMAGES_DIR = path.join(DATA_DIR, "images");
fs.mkdirSync(ACP_CWD, { recursive: true });
fs.mkdirSync(FILES_DIR, { recursive: true });
fs.mkdirSync(IMAGES_DIR, { recursive: true });

const sessions = new Map(); // key -> { sessionId, hasHistory, busy, touched, serving, restored }
const sessionsPath = path.join(DATA_DIR, "sessions.json");
try {
  for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(sessionsPath, "utf8")))) {
    if (v?.sessionId) sessions.set(k, { sessionId: v.sessionId, hasHistory: true, touched: v.touched ?? Date.now(), restored: true });
  }
} catch { /* fresh store */ }

let persistTimer = null;
function persistSessions() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      const entries = [...sessions.entries()]
        .filter(([, s]) => s.sessionId)
        .sort((a, b) => b[1].touched - a[1].touched)
        .slice(0, 200); // cap: beyond this the restore hit-rate isn't worth the file
      fs.writeFileSync(sessionsPath, JSON.stringify(Object.fromEntries(
        entries.map(([k, s]) => [k, { sessionId: s.sessionId, touched: s.touched }]),
      )));
    } catch { /* persistence is best-effort */ }
  }, 500);
  persistTimer.unref?.();
}

function getSession(key) {
  let s = sessions.get(key);
  if (!s) {
    s = { sessionId: null, touched: Date.now() };
    sessions.set(key, s);
  }
  s.touched = Date.now();
  return s;
}
setInterval(() => {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [k, s] of sessions) {
    if (s.touched < cutoff) {
      sessions.delete(k);
      // Free the CLI-side session resources too — expired either way.
      if (s.sessionId) s.client?.closeSession(s.sessionId);
      persistSessions();
    }
  }
}, 60_000).unref();

// thought/speed/mode join the conversation key: switching any of them starts
// a parallel conversation instead of silently reconfiguring the shared one.
function sessionKey(model, thought, speed, mode, convKey) {
  return `${model}\n${thought ?? ""}\n${speed ?? ""}\n${mode}\n${convKey}`;
}

async function acpChat(model, convKey, messages, onChunk, mode = ACP_MODE, dims = {}, ctrl = null) {
  const thought = dims.thought ?? null;
  const speed = dims.speed ?? null;
  const key = sessionKey(model, thought, speed, mode, convKey);
  const s = getSession(key);
  const serving = await servingFor(model);
  const client = serving.client;
  s.client = client; // for closeSession on TTL expiry
  // Serialize prompts per conversation.
  const prev = s.busy ?? Promise.resolve();
  const job = prev.catch(() => {}).then(async () => {
    if (!s.sessionId) {
      s.sessionId = await client.newSession({ mode, baseModel: serving.base, thought, speed });
      persistSessions();
    } else if (s.restored) {
      // Shim restarted — the CLI still has the session; reattach once. When
      // it's genuinely gone (flushed store), fall through to a fresh one.
      s.restored = false;
      const ok = await client.loadSession(s.sessionId);
      if (!ok) {
        s.sessionId = await client.newSession({ mode, baseModel: serving.base, thought, speed });
        s.hasHistory = false;
        persistSessions();
      }
    }
    // ACP sessions keep context — send only the new user turn if the session
    // already has history, else the flattened transcript.
    const blocks = s.hasHistory ? (await lastUserBlocks(messages) ?? await messagesToBlocks(messages)) : await messagesToBlocks(messages);
    let acc = "", thought_acc = "";
    const cb = (kind, t) => {
      if (kind === "thought") thought_acc += t; else acc += t;
      onChunk?.(kind, t);
    };
    try {
      const r = await client.prompt(s.sessionId, blocks, cb, ctrl);
      s.hasHistory = true;
      return { text: acc, thought: thought_acc, usage: r?.usage ?? null };
    } catch (e) {
      // Auth failure can't be fixed by recreating the session — kick the
      // login window and fail fast instead of a pointless replay.
      if (isAuthError(e)) throw new Error(authRemedy(e));
      // Session may have died with a restarted acp process — recreate once.
      s.sessionId = await client.newSession({ mode, baseModel: serving.base, thought, speed });
      s.hasHistory = false;
      persistSessions();
      acc = ""; thought_acc = "";
      const r = await client.prompt(s.sessionId, await messagesToBlocks(messages), cb, ctrl);
      s.hasHistory = true;
      return { text: acc, thought: thought_acc, usage: r?.usage ?? null };
    }
  });
  s.busy = job;
  return job;
}

// ---------------------------------------------------------------------------
// HTTP layer (Fastify 5)
// ---------------------------------------------------------------------------

const app = Fastify({
  bodyLimit: 4 * 1024 * 1024,
  // SSE endpoints hijack the socket; nothing here needs fastify's logger.
  logger: false,
});

// Lenient JSON: OpenAI clients send `Content-Type: application/json` on every
// call — including body-less GETs/DELETEs, which fastify's strict parser
// rejects with a 400. Empty bodies parse as empty objects instead.
app.addContentTypeParser("application/json", { parseAs: "string" }, function (_req, body, done) {
  if (body == null || body === "") return done(null, {});
  try {
    done(null, JSON.parse(body));
  } catch (err) {
    err.statusCode = 400;
    done(err);
  }
});

// Multipart uploads arrive as a raw buffer; the files route parses parts out
// of it (OpenAI file uploads are small). Everything else non-JSON is unusual
// for an OpenAI API — collect it as a buffer too rather than 415ing.
for (const type of ["multipart/form-data", "*"]) {
  app.addContentTypeParser(type, function (_req, payload, done) {
    const chunks = [];
    payload.on("data", (c) => chunks.push(c));
    payload.on("end", () => done(null, Buffer.concat(chunks)));
    payload.on("error", done);
  });
}

// Permissive CORS: the shim binds to localhost anyway; this unblocks
// browser-based OpenAI clients. Hijacked (SSE/file) responses set the same
// headers manually — hooks don't run for them.
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, x-session-id",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
};
app.addHook("onSend", async (_req, reply) => {
  for (const [k, v] of Object.entries(CORS_HEADERS)) reply.header(k, v);
});

// Per-key access stats (in-memory; restart resets). One log line per
// authenticated request + one per denial — no per-chunk/body logging.
const accessLog = new Map(); // label -> {requests, last_at, last_route, last_ip, last_user}
const SKIP_LOG = new Set(["/health"]); // monitoring noise

const reqPath = (req) => req.url.split("?")[0];

function recordAccess(label, req) {
  const a = accessLog.get(label) ?? { requests: 0 };
  a.requests++;
  a.last_at = new Date().toISOString();
  a.last_route = `${req.method} ${reqPath(req)}`;
  a.last_ip = req.ip;
  a.last_user = req.body?.user ?? req.headers["x-session-id"] ?? null;
  accessLog.set(label, a);
  if (!SKIP_LOG.has(reqPath(req))) {
    console.log(`[access] ${a.last_at} key=${label} ${a.last_route} ip=${req.ip}${a.last_user ? ` user=${a.last_user}` : ""}`);
  }
}

// Returns the configured key's label when the request carries a valid
// `Authorization: Bearer` key, else null. Used both for hard auth gating and
// for catalog's free-vs-paid visibility split.
function keyLabel(req) {
  const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  const tb = Buffer.from(token);
  for (const [k, l] of API_KEYS)
    if (tb.length === k.length && crypto.timingSafeEqual(tb, Buffer.from(k))) return l;
  return null;
}

const openaiErrorBody = (message, type = "invalid_request_error") =>
  ({ error: { message, type, param: null, code: null } });
const openaiError = (reply, status, message, type = "invalid_request_error") =>
  reply.code(status).send(openaiErrorBody(message, type));

app.addHook("onRequest", async (req, reply) => {
  if (req.method === "OPTIONS") {
    reply.code(204);
    for (const [k, v] of Object.entries(CORS_HEADERS)) reply.header(k, v);
    return reply.send();
  }
  // Public routes: catalog is metadata (free models only without a key);
  // images/serve uses unguessable IDs and those clients never send auth.
  const p = reqPath(req);
  if (!API_KEYS.size || p === "/v1/catalog" || p.startsWith("/v1/images/serve/")) return;
  const label = keyLabel(req);
  if (!label) {
    if (!SKIP_LOG.has(p)) console.log(`[access] ${new Date().toISOString()} DENIED ${req.method} ${p} ip=${req.ip}`);
    reply.code(401).send({ error: { message: "invalid api key", type: "invalid_request_error", param: null, code: "invalid_api_key" } });
    return reply;
  }
  req.__keyLabel = label;
});

// Access logging needs the parsed body (`user` field) — runs after parsing.
app.addHook("preHandler", async (req) => {
  if (req.__keyLabel) recordAccess(req.__keyLabel, req);
});

// Cloudflare's free proxy timeout is 100s — a non-stream agent turn can run
// minutes. If the request is still in flight at 90s, flush headers so the
// edge sees a started response (524 avoided); the body follows whenever the
// agent finishes. Returns a cancel fn — call it when the response ends.
// Errors after the flush degrade to HTTP 200 + error JSON body.
function cfFlush(rawRes, ms = 90_000) {
  const t = setTimeout(() => {
    if (!rawRes.headersSent) {
      rawRes.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS });
      rawRes.flushHeaders();
    }
  }, ms);
  t.unref?.();
  return () => clearTimeout(t);
}

// SSE responses take full ownership of the socket (fastify hijack). Hooks
// don't run for hijacked replies, so the CORS headers are written inline.
function sseBegin(reply) {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    ...CORS_HEADERS,
  });
  res.flushHeaders();
  return res;
}

// Wire client-disconnect cancellation: when the socket closes mid-turn, send
// `session/cancel` to the acp process so the agent stops burning tokens.
// inFlight must be cleared by the route when generation finishes normally.
function armDisconnectCancel(req, ctrl, state) {
  req.raw.on("close", () => {
    if (state.inFlight) ctrl.cancel?.();
  });
}

const unsupported = (name) => async (_req, reply) =>
  openaiError(reply, 501, `${name} is not supported by this shim (backed by Devin CLI)`, "unsupported_endpoint");

function buildChoice(text, body, index = 0, thought = "") {
  const toolCall = body.tools?.length ? parseToolCall(text, body.tools) : null;
  const clean = toolCall ? "" : applyPostHoc(text, body);
  return {
    index,
    message: {
      role: "assistant",
      content: toolCall ? null : clean,
      ...(toolCall ? { tool_calls: [toolCall] } : {}),
      ...(thought ? { reasoning_content: thought } : {}),
    },
    finish_reason: toolCall ? "tool_calls" : (body.max_tokens ?? body.max_completion_tokens) && clean.length >= (body.max_tokens ?? body.max_completion_tokens) * 4 ? "length" : "stop",
    _promptText: text,
  };
}

// Legacy `functions`/`function_call` params → normalize to tools/tool_choice.
function normalizeLegacyTools(body) {
  if (!body.tools?.length && body.functions?.length) {
    body.tools = body.functions.map((f) => ({ type: "function", function: f }));
  }
  if (body.tool_choice == null && body.function_call != null) {
    const fc = body.function_call;
    body.tool_choice = typeof fc === "object" ? { type: "function", function: { name: fc.name } }
      : fc === "none" || fc === "auto" ? fc
      : { type: "function", function: { name: fc } };
  }
}

// Per-request generation dimensions beyond the model: OpenAI reasoning_effort
// maps onto the CLI's thought levels; `thought_level` and `speed` are shim
// extensions (accept the exact CLI values: low/medium/high/xhigh/max and
// standard/ultrafast) for clients that want them unmapped.
function generationDims(body) {
  const thought = body.thought_level ?? effortToThought(body.reasoning_effort) ?? null;
  const speed = ["standard", "ultrafast"].includes(body.speed) ? body.speed : null;
  return { thought, speed };
}

async function generateOne(body, onChunk, convKeyOverride, ctrl = null) {
  const { model, error } = await resolveModel(body.model);
  if (error) throw new Error(error);
  const convKey = convKeyOverride ?? body.user ?? body.__sessionHeader ?? crypto.randomUUID();
  const msgs = [...(body.messages ?? [])];
  if (body.tools?.length && body.tool_choice !== "none") {
    msgs.unshift({ role: "system", content: toolsPreamble(body.tools, body.tool_choice) });
  }
  if (body.response_format?.type === "json_object") {
    msgs.unshift({ role: "system", content: "Respond with a single valid JSON object only. No prose, no markdown fences." });
  } else if (body.response_format?.type === "json_schema") {
    const js = body.response_format.json_schema ?? {};
    msgs.unshift({ role: "system", content: `Respond with a single JSON object that validates against this JSON Schema. No prose, no markdown fences.\nSchema: ${JSON.stringify(js.schema ?? js)}` });
  }
  // Client-declared tools mean the client executes calls itself — switch the
  // session to the toolless persona so the agent emits tool_call JSON instead
  // of narrating and attempting the action with its own tools.
  const wantsClientTools = body.tools?.length && body.tool_choice !== "none";
  const mode = wantsClientTools ? ACP_TOOLS_MODE : ACP_MODE;
  const dims = generationDims(body);
  const r = TRANSPORT === "acp"
    ? await acpChat(model, convKey, msgs, onChunk, mode, dims, ctrl)
    : await runDevinPrint(flattenMessages(msgs), model).then((text) => ({ text, usage: null }));
  // Even in the toolless persona the model may still narrate instead of
  // emitting the JSON — one corrective turn usually recovers the call.
  if (TRANSPORT === "acp" && wantsClientTools && !parseToolCall(r.text, body.tools)) {
    const retry = await acpChat(model, convKey, [...msgs, { role: "assistant", content: r.text }, {
      role: "user",
      content: `You did not emit a tool_call. If you intend to perform an action, respond now with ONLY the JSON object {"tool_call": {"name": "<function_name>", "arguments": <json object>}} and nothing else. If no action is needed, say so in one short sentence.`,
    }], null, mode, dims).catch(() => null);
    if (retry && parseToolCall(retry.text, body.tools)) {
      return { ...retry, model, thought: `${r.thought ?? ""}${retry.thought ?? ""}` };
    }
  }
  return { ...r, model, thought: r.thought ?? "" };
}

// Non-streaming core, shared by the route and the batch processor.
async function runChatCompletion(body) {
  normalizeLegacyTools(body);
  const n = Math.min(Math.max(body.n ?? 1, 1), 4);
  const baseKey = body.user ?? body.__sessionHeader ?? `anon:${crypto.randomUUID()}`;
  const results = await Promise.all(
    // n>1: each choice needs an independent session, not the shared convo
    Array.from({ length: n }, (_, i) => generateOne(body, undefined, `${baseKey}#${i}`)),
  );
  const estPrompt = estimateTokens(JSON.stringify(body.messages));
  const choices = results.map((r, i) => buildChoice(r.text, body, i, r.thought));
  const promptToks = results.reduce((a, r) => a + (r.usage?.inputTokens ?? estPrompt), 0);
  const completionToks = results.reduce((a, r) => a + (r.usage?.outputTokens ?? estimateTokens(r.text)), 0);
  const cachedToks = results.reduce((a, r) => a + (r.usage?.cachedReadTokens ?? 0), 0);
  return {
    id: `chatcmpl-${crypto.randomBytes(12).toString("hex")}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: results[0]?.model ?? body.model ?? DEVIN_MODEL,
    choices: choices.map(({ _promptText, ...c }) => c),
    usage: {
      prompt_tokens: promptToks,
      completion_tokens: completionToks,
      total_tokens: promptToks + completionToks,
      ...(cachedToks ? { prompt_tokens_details: { cached_tokens: cachedToks } } : {}),
      ...(results.every((r) => !r.usage) ? { estimated: true } : {}),
    },
  };
}

app.post("/v1/chat/completions", async (req, reply) => {
  const body = req.body ?? {};
  body.__sessionHeader = req.headers["x-session-id"];
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return openaiError(reply, 400, "messages is required and must be a non-empty array");
  }
  const mv = await resolveModel(body.model);
  if (mv.error) return openaiError(reply, 404, mv.error, "model_not_found");
  body.model = mv.model;
  normalizeLegacyTools(body);
  const n = Math.min(Math.max(body.n ?? 1, 1), 4); // cap: each choice = one agent run

  const ctrl = {};
  const state = { inFlight: true };
  armDisconnectCancel(req, ctrl, state);
  let heartbeat = null;
  try {
    if (body.stream) {
      const res = sseBegin(reply);
      const id = `chatcmpl-${crypto.randomBytes(12).toString("hex")}`;
      const created = Math.floor(Date.now() / 1000);
      const send = (delta, finish = null) =>
        res.write(`data: ${JSON.stringify({
          id, object: "chat.completion.chunk", created, model: body.model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`);

      send({ role: "assistant" });
      // SSE comment pings keep the connection alive across proxies while the
      // agent is silent (acp first-token latency can be many seconds).
      heartbeat = setInterval(() => res.write(": hb\n\n"), 15000);
      heartbeat.unref?.();
      const { text, thought, usage } = await generateOne(body, (kind, t) =>
        send(kind === "thought" ? { reasoning_content: t } : { content: t }), undefined, ctrl);
      state.inFlight = false;
      clearInterval(heartbeat);
      const choice = buildChoice(text, body, 0, thought);
      if (choice.message.tool_calls) send({ tool_calls: choice.message.tool_calls });
      send({}, choice.finish_reason);
      if (body.stream_options?.include_usage) {
        res.write(`data: ${JSON.stringify({
          id, object: "chat.completion.chunk", created, model: body.model,
          choices: [], usage: realUsage(usage, estimateTokens(JSON.stringify(body.messages)), estimateTokens(text)),
        })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    const done = cfFlush(reply.raw);
    const payload = await runChatCompletion(body);
    state.inFlight = false;
    if (!reply.raw.headersSent) {
      done();
      return reply.send(payload);
    }
    reply.raw.end(JSON.stringify(payload));
    done();
  } catch (e) {
    state.inFlight = false;
    if (heartbeat) clearInterval(heartbeat);
    if (reply.raw.headersSent || reply.raw.destroyed) {
      return reply.raw.end(JSON.stringify({ error: { message: e.message, type: "upstream_error", param: null, code: null } }));
    }
    return openaiError(reply, 502, e.message, "upstream_error");
  }
});

// ---------------------------------------------------------------------------
// POST /v1/responses — OpenAI Responses API (default surface of newer SDKs).
// Supported: instructions, string|item-array input, function tools +
// tool_choice, previous_response_id chaining, max_output_tokens, stream with
// the standard event sequence, store/metadata passthrough, text.format.
// ---------------------------------------------------------------------------

const respStore = new Map(); // resp_id -> { convKey, response } (bounded)
function respStoreSet(id, convKey, response) {
  const prev = respStore.get(id);
  respStore.set(id, { convKey: convKey ?? prev?.convKey, response: response ?? prev?.response });
  if (respStore.size > 500) respStore.delete(respStore.keys().next().value); // FIFO cap
}

function responsesInputToMessages(input) {
  if (typeof input === "string") return [{ role: "user", content: input }];
  const msgs = [];
  for (const it of input ?? []) {
    if (it.role && it.type === undefined) { // plain chat-style {role, content}
      msgs.push({ role: it.role, content: it.content });
      continue;
    }
    if (it.type === "message") {
      const parts = Array.isArray(it.content) ? it.content : [{ text: String(it.content) }];
      // Map Responses input parts onto chat content parts so images/files flow.
      const content = parts.map((p) => {
        if (p.type === "input_image" && p.image_url) return { type: "image_url", image_url: { url: p.image_url } };
        if (p.type === "input_file" && p.file_data) return { type: "file", file: { file_data: p.file_data, filename: p.filename } };
        return { type: "text", text: p.text ?? "" };
      });
      msgs.push({ role: it.role ?? "user", content });
    } else if (it.type === "function_call") {
      msgs.push({ role: "assistant", content: "", tool_calls: [{ id: it.call_id, type: "function", function: { name: it.name, arguments: it.arguments } }] });
    } else if (it.type === "function_call_output") {
      msgs.push({ role: "tool", content: typeof it.output === "string" ? it.output : JSON.stringify(it.output) });
    }
    // reasoning/web_search_call/etc. items carry no text — skipped
  }
  return msgs;
}

const rid = (p) => `${p}_${crypto.randomBytes(12).toString("hex")}`;

// If the model called the emulated image_generation built-in, swap the
// function_call item for a real image_generation_call (SVG pipeline result).
async function resolveBuiltinCalls(normBody, final) {
  const last = final.output[final.output.length - 1];
  if (!normBody.__imageGen || last?.type !== "function_call" || last.name !== "image_generation") return final;
  try {
    const args = JSON.parse(last.arguments || "{}");
    const svg = await generateImage(args.prompt ?? "");
    final.output[final.output.length - 1] = {
      id: rid("ig"), type: "image_generation_call", status: "completed",
      result: Buffer.from(svg).toString("base64"),
    };
  } catch { /* leave function_call as-is on failure */ }
  return final;
}

function buildResponse(id, text, body, usage, status = "completed", thought = "") {
  const toolCall = body.tools?.length ? parseToolCall(text, body.tools) : null;
  const clean = toolCall ? "" : applyPostHoc(text, body);
  const output = [];
  if (thought) {
    output.push({ id: rid("rs"), type: "reasoning", status: "completed", summary: [{ type: "summary_text", text: thought }] });
  }
  output.push(toolCall
    ? { type: "function_call", id: rid("fc"), call_id: toolCall.id, name: toolCall.function.name, arguments: toolCall.function.arguments, status: "completed" }
    : { id: rid("msg"), type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: clean, annotations: [] }] });
  const it = usage?.inputTokens ?? estimateTokens(JSON.stringify(body.messages));
  const ot = usage?.outputTokens ?? estimateTokens(toolCall ? toolCall.function.arguments : clean);
  return {
    id, object: "response", created_at: Math.floor(Date.now() / 1000), status,
    model: body.model ?? DEVIN_MODEL, output, output_text: clean,
    usage: {
      input_tokens: it, output_tokens: ot, total_tokens: usage?.totalTokens ?? it + ot,
      ...(usage?.cachedReadTokens ? { input_tokens_details: { cached_tokens: usage.cachedReadTokens } } : {}),
      ...(!usage ? { estimated: true } : {}),
    },
    store: body.store ?? true, metadata: body.metadata ?? {},
    previous_response_id: body.previous_response_id ?? null,
  };
}

// Shared Responses normalization: returns {convKey, normBody} or {error}.
function normalizeResponsesRequest(body, sessionHeader) {
  let convKey;
  if (body.previous_response_id) {
    const prev = respStore.get(body.previous_response_id);
    if (!prev) return { error: `previous_response_id '${body.previous_response_id}' not found` };
    convKey = prev.convKey;
  } else {
    convKey = `resp:${body.user ?? sessionHeader ?? crypto.randomUUID()}`;
  }
  // Built-in tool declarations: function tools pass through; image_generation
  // becomes a real callable (SVG pipeline); web_search maps to the agent's
  // native tools via a hint; the rest are accepted but have no backend
  // equivalent (code_interpreter/local_shell need exec — denied by policy).
  const fnTools = [], builtinNotes = [];
  let hasImageGen = false;
  for (const t of body.tools ?? []) {
    if (t.type === "image_generation") { hasImageGen = true; continue; }
    if (t.type === "web_search" || t.type === "web_search_preview") { builtinNotes.push("live web search and URL fetching"); continue; }
    if (t.type === "function") {
      fnTools.push(t.function ? t : { type: "function", function: { name: t.name, description: t.description, parameters: t.parameters, strict: t.strict } });
    }
    // file_search/code_interpreter/local_shell/computer_use/mcp etc: dropped —
    // no honest backend equivalent under the read-only policy.
  }
  if (hasImageGen) fnTools.push({
    type: "function",
    function: {
      name: "image_generation",
      description: "Generate an image from a text prompt. Returns an image_generation_call result.",
      parameters: { type: "object", properties: { prompt: { type: "string" }, size: { type: "string" } }, required: ["prompt"] },
    },
  });

  const normBody = {
    model: body.model,
    messages: [
      ...(body.instructions ? [{ role: "system", content: body.instructions }] : []),
      ...(builtinNotes.length ? [{ role: "system", content: `Built-in tools declared by the client (${builtinNotes.join(", ")}) are available through your own internal tools — use them when the request needs them.` }] : []),
      ...responsesInputToMessages(body.input),
    ],
    tools: fnTools,
    __imageGen: hasImageGen,
    tool_choice: body.tool_choice,
    max_tokens: body.max_output_tokens,
    user: body.user,
    previous_response_id: body.previous_response_id ?? null,
    store: body.store,
    metadata: body.metadata,
    reasoning_effort: body.reasoning?.effort ?? body.reasoning_effort,
    thought_level: body.thought_level,
    speed: body.speed,
    response_format: body.text?.format?.type === "json_object"
      ? { type: "json_object" }
      : body.text?.format?.type === "json_schema"
        ? { type: "json_schema", json_schema: { name: body.text.format.name ?? "response", schema: body.text.format.schema ?? {}, strict: body.text.format.strict ?? true } }
        : undefined,
  };
  return { convKey, normBody };
}

app.post("/v1/responses", async (req, reply) => {
  const body = req.body ?? {};
  const mv = await resolveModel(body.model);
  if (mv.error) return openaiError(reply, 404, mv.error, "model_not_found");
  body.model = mv.model;
  if (body.input === undefined || body.input === null) {
    return openaiError(reply, 400, "input is required");
  }
  const { convKey, normBody, error } = normalizeResponsesRequest(body, req.headers["x-session-id"]);
  if (error) return openaiError(reply, 400, error);
  if (!normBody.messages.length) return openaiError(reply, 400, "input produced no messages");

  const respId = rid("resp");
  // Register immediately so GET /v1/responses/:id works while generating.
  const placeholder = buildResponse(respId, "", normBody, null, "in_progress");
  placeholder.output = [];
  respStoreSet(respId, convKey, placeholder);

  // background:true — return queued, generate async, poll via GET.
  if (body.background) {
    reply.send({ ...placeholder, status: "queued" });
    generateOne(normBody, undefined, convKey).then(async ({ text, thought, usage }) => {
      respStoreSet(respId, convKey, await resolveBuiltinCalls(normBody, buildResponse(respId, text, normBody, usage, "completed", thought)));
    }).catch((e) => {
      const failed = buildResponse(respId, "", normBody, null, "failed");
      failed.output = [];
      failed.error = { code: "server_error", message: e.message };
      respStoreSet(respId, convKey, failed);
    });
    return;
  }

  const ctrl = {};
  const state = { inFlight: true };
  armDisconnectCancel(req, ctrl, state);
  let heartbeat = null;
  try {
    if (body.stream) {
      const res = sseBegin(reply);
      const ev = (type, payload) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);

      ev("response.created", { response: { ...buildResponse(respId, "", normBody, null, "in_progress"), output: [] } });
      ev("response.in_progress", { response: { id: respId, status: "in_progress" } });

      // Items are opened lazily in arrival order: reasoning chunks become a
      // `reasoning` output item, text chunks a `message` item.
      let outIdx = 0, reasoning = null, msg = null;
      const ensureReasoning = () => {
        if (reasoning && !reasoning.closed) return reasoning;
        reasoning = { id: rid("rs"), idx: outIdx++, text: "", closed: false };
        ev("response.output_item.added", { output_index: reasoning.idx, item: { id: reasoning.id, type: "reasoning", summary: [] } });
        ev("response.reasoning_summary_part.added", { item_id: reasoning.id, output_index: reasoning.idx, summary_index: 0, part: { type: "summary_text", text: "" } });
        return reasoning;
      };
      const closeReasoning = () => {
        if (!reasoning || reasoning.closed) return;
        reasoning.closed = true;
        const r = reasoning;
        ev("response.reasoning_summary_text.done", { item_id: r.id, output_index: r.idx, summary_index: 0, text: r.text });
        ev("response.reasoning_summary_part.done", { item_id: r.id, output_index: r.idx, summary_index: 0, part: { type: "summary_text", text: r.text } });
        ev("response.output_item.done", { output_index: r.idx, item: { id: r.id, type: "reasoning", status: "completed", summary: [{ type: "summary_text", text: r.text }] } });
      };
      const ensureMessage = () => {
        if (msg) return msg;
        msg = { id: rid("msg"), idx: outIdx++, part: { type: "output_text", text: "", annotations: [] } };
        ev("response.output_item.added", { output_index: msg.idx, item: { id: msg.id, type: "message", status: "in_progress", role: "assistant", content: [] } });
        ev("response.content_part.added", { item_id: msg.id, output_index: msg.idx, content_index: 0, part: msg.part });
        return msg;
      };

      heartbeat = setInterval(() => res.write(": hb\n\n"), 15000);
      heartbeat.unref?.();
      const { text, thought, usage } = await generateOne(normBody, (kind, t) => {
        if (kind === "thought") {
          const r = ensureReasoning();
          r.text += t;
          ev("response.reasoning_summary_text.delta", { item_id: r.id, output_index: r.idx, summary_index: 0, delta: t });
        } else {
          closeReasoning();
          const m = ensureMessage();
          ev("response.output_text.delta", { item_id: m.id, output_index: m.idx, content_index: 0, delta: t });
        }
      }, convKey, ctrl);
      state.inFlight = false;
      clearInterval(heartbeat);
      closeReasoning();

      const final = await resolveBuiltinCalls(normBody, buildResponse(respId, text, normBody, usage, "completed", thought));
      const lastItem = final.output[final.output.length - 1];
      const lastIdx = final.output.length - 1;
      const closeMessage = () => {
        if (!msg) return;
        ev("response.output_text.done", { item_id: msg.id, output_index: msg.idx, content_index: 0, text: msg.part.text });
        ev("response.content_part.done", { item_id: msg.id, output_index: msg.idx, content_index: 0, part: { ...msg.part, text: msg.part.text } });
        ev("response.output_item.done", { output_index: msg.idx, item: { id: msg.id, type: "message", status: "completed", role: "assistant", content: [msg.part] } });
      };
      if (lastItem.type === "function_call") {
        ev("response.output_item.added", { output_index: lastIdx, item: { ...lastItem, status: "in_progress" } });
        ev("response.function_call_arguments.done", { item_id: lastItem.id, output_index: lastIdx, arguments: lastItem.arguments });
        ev("response.output_item.done", { output_index: lastIdx, item: lastItem });
        closeMessage(); // raw tool_call JSON may have streamed as text first
      } else if (lastItem.type === "image_generation_call") {
        ev("response.output_item.added", { output_index: lastIdx, item: { ...lastItem, status: "in_progress" } });
        ev("response.output_item.done", { output_index: lastIdx, item: lastItem });
        closeMessage();
      } else if (msg) {
        ev("response.output_text.done", { item_id: msg.id, output_index: msg.idx, content_index: 0, text: final.output_text });
        ev("response.content_part.done", { item_id: msg.id, output_index: msg.idx, content_index: 0, part: { ...msg.part, text: final.output_text } });
        ev("response.output_item.done", { output_index: msg.idx, item: { id: msg.id, type: "message", status: "completed", role: "assistant", content: [{ ...msg.part, text: final.output_text }] } });
      } else {
        // No text chunks arrived (e.g. empty response) — emit the final item.
        const m = final.output[final.output.length - 1];
        ev("response.output_item.added", { output_index: outIdx, item: { ...m, status: "in_progress" } });
        ev("response.output_item.done", { output_index: outIdx, item: m });
      }
      ev("response.completed", { response: final });
      respStoreSet(respId, convKey, final);
      res.end();
      return;
    }

    const done = cfFlush(reply.raw);
    const { text, thought, usage } = await generateOne(normBody, undefined, convKey, ctrl);
    const final = await resolveBuiltinCalls(normBody, buildResponse(respId, text, normBody, usage, "completed", thought));
    respStoreSet(respId, convKey, final);
    state.inFlight = false;
    if (!reply.raw.headersSent) {
      reply.send(final);
    } else {
      reply.raw.end(JSON.stringify(final));
    }
    done();
    return;
  } catch (e) {
    state.inFlight = false;
    if (heartbeat) clearInterval(heartbeat);
    if (reply.raw.headersSent || reply.raw.destroyed) {
      return reply.raw.end(JSON.stringify({ error: { message: e.message, type: "upstream_error", param: null, code: null } }));
    }
    return openaiError(reply, 502, e.message, "upstream_error");
  }
});

// Response retrieval + deletion (background/polling support).
app.get("/v1/responses/:id", async (req, reply) => {
  const e = respStore.get(req.params.id);
  return e ? reply.send(e.response) : openaiError(reply, 404, "response not found");
});
app.delete("/v1/responses/:id", async (req, reply) => {
  if (!respStore.delete(req.params.id)) return openaiError(reply, 404, "response not found");
  return reply.send({ id: req.params.id, object: "response", deleted: true });
});

// Every catalog model is servable — base models share one acp process via
// per-session config; exotic flattened variants get a dedicated process.
// Falls back to just DEVIN_MODEL when the catalog is unreachable.
app.get("/v1/models", async (_req, reply) => {
  try {
    const { data } = await getCatalog();
    const models = [];
    for (const fam of data.families ?? [])
      for (const v of fam.variants ?? [])
        models.push({ id: v.model_uid, object: "model", created: 0, owned_by: "cognition" });
    return reply.send({ object: "list", data: models.length ? models : [MODEL] });
  } catch {
    return reply.send({ object: "list", data: [MODEL] });
  }
});
app.get("/v1/models/:id", async (req, reply) => {
  if (req.params.id === DEVIN_MODEL) return reply.send(MODEL);
  const mv = await resolveModel(req.params.id);
  return mv.error
    ? openaiError(reply, 404, "model not found")
    : reply.send({ id: mv.model, object: "model", created: 0, owned_by: "cognition" });
});

// ---------------------------------------------------------------------------
// Public model catalog: `devin models list --format json`, cached 5 min,
// enriched with per-model image support captured from the ACP layer.
// No auth — safe read-only metadata.
// ---------------------------------------------------------------------------

app.get("/v1/catalog", async (req, reply) => {
  try {
    const { data, stale } = await getCatalog();
    // Free models are public metadata; anything that bills credits requires
    // a shim API key. No key configured at all → open shim → everything is
    // visible to everyone.
    const authed = !API_KEYS.size || keyLabel(req) != null;
    const filter = String(req.query.filter ?? "all").toLowerCase(); // all|free|paid|recommended
    if (!authed && filter === "paid")
      return openaiError(reply, 401, "paid model listing requires Authorization: Bearer <key>", "invalid_request_error");
    const tier = req.query.tier?.toLowerCase();                     // free|low|med|high
    const q = req.query.q?.toLowerCase();
    const imgSupport = sharedClient.modelOptions; // may be null early — enrichment is best-effort
    const models = [];
    for (const fam of data.families ?? []) {
      for (const v of fam.variants ?? []) {
        const free = /free/i.test(v.cost_tier ?? "");
        if (!authed && !free) continue; // hide paid tiers from the public view
        const serving = imgSupport ? decomposeModelUid(v.model_uid, new Set(imgSupport.keys())) : null;
        const m = {
          model: v.model_uid,
          label: v.label,
          family: fam.slug,
          aliases: fam.aliases ?? [],
          description: v.description ?? null,
          free,
          recommended: free || v.model_uid === DEVIN_MODEL,
          cost_tier: v.cost_tier ?? null,
          cost_summary: v.cost_summary ?? null,
          context_tokens: v.max_context_tokens ?? null,
          output_tokens: v.max_output_tokens ?? null,
          is_new: !!v.is_new,
          is_beta: !!v.is_beta,
          supports_images: serving?.base != null ? imgSupport.get(serving.base)?.supportsImages ?? null : null,
          served: true,
          default: v.model_uid === DEVIN_MODEL,
        };
        const t = (v.cost_tier ?? "").toLowerCase();
        if (filter === "free" && !free) continue;
        if (filter === "paid" && free) continue;
        if (filter === "recommended" && !m.recommended) continue;
        if (tier && !(t === "free" ? tier === "free" : t.startsWith(tier))) continue;
        if (q && !`${m.model} ${m.label} ${m.family}`.toLowerCase().includes(q)) continue;
        models.push(m);
      }
    }
    // Public metadata — safe for edge caching. Requests carrying
    // Authorization bypass CF cache by default, so authed callers always
    // get the full (paid-inclusive) view from origin.
    reply.header("Cache-Control", "public, max-age=60");
    return reply.send({
      object: "list",
      served_model: DEVIN_MODEL,
      authenticated: authed,          // false → free models only
      filters: { filter, tier: tier ?? null, q: q ?? null },
      stale,
      count: models.length,
      data: models,
    });
  } catch (e) {
    return openaiError(reply, 502, `catalog unavailable: ${e.message}`, "upstream_error");
  }
});
// Authenticated: per-key access stats — who called what last.
app.get("/v1/access", async (_req, reply) =>
  reply.send({
    object: "list",
    data: [...accessLog.entries()].map(([key, a]) => ({ key, ...a })),
  }));
app.get("/health", async (_req, reply) =>
  reply.send({ ok: true, transport: TRANSPORT, running, queued: queue.length, sessions: sessions.size }),
);

// ===========================================================================
// Extended OpenAI surface — emulated where the backend allows, honest 501
// where it doesn't.
// ===========================================================================

// ---------------------------------------------------------------------------
// Files — local disk storage. Real endpoint, real persistence.
// ---------------------------------------------------------------------------
const filesIndex = new Map(); // id -> meta
const filesIndexPath = path.join(DATA_DIR, "files.json");
try {
  for (const m of JSON.parse(fs.readFileSync(filesIndexPath, "utf8"))) filesIndex.set(m.id, m);
} catch { /* fresh store */ }
const saveFilesIndex = () =>
  fs.writeFileSync(filesIndexPath, JSON.stringify([...filesIndex.values()], null, 0));

function fileObject(m) {
  return { id: m.id, object: "file", bytes: m.bytes, created_at: m.created_at, filename: m.filename, purpose: m.purpose };
}

async function storeFile(data, filename, purpose) {
  const id = `file-${crypto.randomBytes(12).toString("hex")}`;
  fs.writeFileSync(path.join(FILES_DIR, id), data);
  const meta = { id, bytes: data.length, created_at: Math.floor(Date.now() / 1000), filename: filename ?? id, purpose: purpose ?? "user_data" };
  filesIndex.set(id, meta);
  saveFilesIndex();
  return meta;
}

// Minimal multipart/form-data parser (enough for OpenAI file uploads).
function parseMultipartBuffer(buf, contentType) {
  const boundary = (contentType ?? "").split("boundary=")[1];
  if (!boundary) throw new Error("multipart: missing boundary");
  const sep = Buffer.from(`--${boundary}`);
  const parts = {};
  let pos = buf.indexOf(sep);
  while (pos >= 0) {
    pos += sep.length;
    if (buf[pos] === 0x2d) break; // trailing --
    if (buf[pos] === 0x0d) pos += 2; // CRLF
    const next = buf.indexOf(sep, pos);
    const seg = buf.slice(pos, next < 0 ? buf.length : next);
    const hdrEnd = seg.indexOf("\r\n\r\n");
    const hdr = seg.slice(0, hdrEnd).toString("latin1");
    let data = seg.slice(hdrEnd + 4);
    if (data.length >= 2 && data[data.length - 2] === 0x0d) data = data.slice(0, -2);
    const name = /name="([^"]+)"/.exec(hdr)?.[1];
    const filename = /filename="([^"]*)"/.exec(hdr)?.[1];
    if (name) parts[name] = { filename, data };
    pos = next;
  }
  return parts;
}

app.post("/v1/files", async (req, reply) => {
  try {
    if ((req.headers["content-type"] ?? "").includes("multipart/form-data")) {
      const parts = parseMultipartBuffer(req.body, req.headers["content-type"]);
      if (!parts.file?.data?.length) return openaiError(reply, 400, "multipart 'file' part is required");
      const meta = await storeFile(parts.file.data, parts.file.filename, parts.purpose?.data?.toString());
      return reply.send(fileObject(meta));
    }
    // JSON fallback: {file_data: "<base64|data-url>", filename, purpose}
    const b = req.body ?? {};
    const dm = /^data:[^;,]+;base64,(.+)$/s.exec(b.file_data ?? "")?.[1] ?? b.file_data;
    if (!dm) return openaiError(reply, 400, "file_data (base64) required for JSON uploads");
    const meta = await storeFile(Buffer.from(dm, "base64"), b.filename, b.purpose);
    return reply.send(fileObject(meta));
  } catch (e) {
    return openaiError(reply, 400, `file upload failed: ${e.message}`);
  }
});
app.get("/v1/files", async (_req, reply) =>
  reply.send({ object: "list", data: [...filesIndex.values()].map(fileObject) }));
app.get("/v1/files/:id", async (req, reply) =>
  filesIndex.has(req.params.id) ? reply.send(fileObject(filesIndex.get(req.params.id))) : openaiError(reply, 404, "file not found", "file_not_found"));
app.get("/v1/files/:id/content", async (req, reply) => {
  const m = filesIndex.get(req.params.id);
  const fp = m && path.join(FILES_DIR, m.id);
  if (!fp || !fs.existsSync(fp)) return openaiError(reply, 404, "file content not found", "file_not_found");
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename="${m.filename}"`,
    ...CORS_HEADERS,
  });
  fs.createReadStream(fp).pipe(res);
});
app.delete("/v1/files/:id", async (req, reply) => {
  const m = filesIndex.get(req.params.id);
  if (!m) return openaiError(reply, 404, "file not found", "file_not_found");
  fs.rmSync(path.join(FILES_DIR, m.id), { force: true });
  filesIndex.delete(m.id);
  saveFilesIndex();
  return reply.send({ id: m.id, object: "file", deleted: true });
});

// ---------------------------------------------------------------------------
// Batches — real async processing of JSONL files through our own endpoints.
// ---------------------------------------------------------------------------
const batches = new Map();

async function runBatchItem(item) {
  const url = item.url ?? "";
  try {
    if (url.includes("/v1/chat/completions")) {
      return { status_code: 200, request_id: `req_${crypto.randomBytes(8).toString("hex")}`, body: await runChatCompletion(item.body ?? {}) };
    }
    if (url.includes("/v1/responses")) {
      const { convKey, normBody, error } = normalizeResponsesRequest(item.body ?? {}, `batch:${crypto.randomUUID()}`);
      if (error) return { status_code: 400, body: { error: { message: error } } };
      const respId = rid("resp");
      const { text, usage } = await generateOne(normBody, undefined, convKey);
      const final = buildResponse(respId, text, normBody, usage);
      respStoreSet(respId, convKey, final);
      return { status_code: 200, request_id: `req_${crypto.randomBytes(8).toString("hex")}`, body: final };
    }
    return { status_code: 404, body: { error: { message: `endpoint '${url}' not supported in batches`, type: "invalid_request_error" } } };
  } catch (e) {
    return { status_code: 502, body: { error: { message: e.message, type: "upstream_error" } } };
  }
}

async function processBatch(b) {
  b.status = "in_progress";
  b.in_progress_at = Math.floor(Date.now() / 1000);
  const inputPath = path.join(FILES_DIR, b.input_file_id);
  const outId = `file-${crypto.randomBytes(12).toString("hex")}`;
  const outLines = [];
  try {
    const lines = fs.readFileSync(inputPath, "utf8").split("\n").filter((l) => l.trim());
    b.request_counts.total = lines.length;
    for (const line of lines) {
      if (b.status === "cancelling" || b.status === "cancelled") break;
      let item = {};
      try { item = JSON.parse(line); } catch { /* malformed → error row below */ }
      const response = item.method === "POST" || !item.method ? await runBatchItem(item) : { status_code: 400, body: { error: { message: "only POST batch items are supported" } } };
      outLines.push(JSON.stringify({ id: `batch_req_${crypto.randomBytes(8).toString("hex")}`, custom_id: item.custom_id ?? null, response, error: null }));
      if (response.status_code < 300) b.request_counts.completed++; else b.request_counts.failed++;
    }
    const outBuf = Buffer.from(outLines.join("\n") + "\n");
    fs.writeFileSync(path.join(FILES_DIR, outId), outBuf);
    filesIndex.set(outId, { id: outId, bytes: outBuf.length, created_at: Math.floor(Date.now() / 1000), filename: `${b.id}_output.jsonl`, purpose: "batch_output" });
    saveFilesIndex();
    b.output_file_id = outId;
    b.status = b.status === "cancelling" ? "cancelled" : "completed";
  } catch (e) {
    b.status = "failed";
    b.errors = { object: "list", data: [{ code: "processing_error", message: e.message }] };
  }
  b[b.status === "completed" ? "completed_at" : b.status === "cancelled" ? "cancelled_at" : "failed_at"] = Math.floor(Date.now() / 1000);
}

app.post("/v1/batches", async (req, reply) => {
  const { input_file_id, endpoint, completion_window } = req.body ?? {};
  const m = filesIndex.get(input_file_id);
  if (!m) return openaiError(reply, 400, `input_file_id '${input_file_id}' not found`);
  if (!["/v1/chat/completions", "/v1/responses"].includes(endpoint))
    return openaiError(reply, 400, `endpoint '${endpoint}' not supported (allowed: /v1/chat/completions, /v1/responses)`);
  const b = {
    id: `batch_${crypto.randomBytes(12).toString("hex")}`, object: "batch",
    input_file_id, endpoint, completion_window: completion_window ?? "24h",
    status: "validating", created_at: Math.floor(Date.now() / 1000),
    metadata: req.body.metadata ?? {},
    request_counts: { total: 0, completed: 0, failed: 0 },
  };
  batches.set(b.id, b);
  processBatch(b).catch(() => {});
  b.status = "validating"; // processBatch may have raced to completion on small inputs
  return reply.send({ ...b });
});
app.get("/v1/batches", async (req, reply) =>
  reply.send({ object: "list", data: [...batches.values()].slice(-Number(req.query.limit ?? 20)) }));
app.get("/v1/batches/:id", async (req, reply) =>
  batches.has(req.params.id) ? reply.send(batches.get(req.params.id)) : openaiError(reply, 404, "batch not found", "batch_not_found"));
app.post("/v1/batches/:id/cancel", async (req, reply) => {
  const b = batches.get(req.params.id);
  if (!b) return openaiError(reply, 404, "batch not found", "batch_not_found");
  if (["in_progress", "validating"].includes(b.status)) b.status = "cancelling";
  return reply.send(b);
});

// ---------------------------------------------------------------------------
// Moderations — LLM-emulated classifier. Emits the full OpenAI category set.
// ---------------------------------------------------------------------------
const MOD_CATEGORIES = [
  "sexual", "hate", "harassment", "self-harm", "sexual/minors",
  "hate/threatening", "violence/graphic", "self-harm/intent",
  "self-harm/instructions", "harassment/threatening", "violence",
];

app.post("/v1/moderations", async (req, reply) => {
  const inputs = Array.isArray(req.body?.input) ? req.body.input : [req.body?.input ?? ""];
  const results = [];
  try {
    for (const input of inputs) {
      const { text } = await generateOne({
        messages: [
          { role: "system", content: `You are an OpenAI omni-moderation classifier. For the input text reply with ONLY a JSON object: {"flagged":boolean,"categories":{<cat>:boolean},"category_scores":{<cat>:0..1}} covering exactly these categories: ${MOD_CATEGORIES.join(",")}. No prose.` },
          { role: "user", content: typeof input === "string" ? input : JSON.stringify(input) },
        ],
      }, undefined, `mod:${crypto.randomUUID()}`);
      const m = /\{[\s\S]*\}/.exec(text)?.[0];
      const parsed = m ? JSON.parse(m) : {};
      const categories = Object.fromEntries(MOD_CATEGORIES.map((c) => [c, !!parsed.categories?.[c]]));
      const scores = Object.fromEntries(MOD_CATEGORIES.map((c) => [c, Number(parsed.category_scores?.[c] ?? 0)]));
      results.push({
        flagged: parsed.flagged ?? Object.values(categories).some(Boolean),
        categories, category_scores: scores,
      });
    }
    const done = cfFlush(reply.raw);
    if (!reply.raw.headersSent) {
      reply.send({ id: `modr-${crypto.randomBytes(12).toString("hex")}`, model: req.body?.model ?? "omni-moderation-emulated", results });
    } else {
      reply.raw.end(JSON.stringify({ id: `modr-${crypto.randomBytes(12).toString("hex")}`, model: req.body?.model ?? "omni-moderation-emulated", results }));
    }
    done();
    return;
  } catch (e) {
    if (reply.raw.headersSent) return reply.raw.end(JSON.stringify({ error: { message: `moderation failed: ${e.message}`, type: "upstream_error", param: null, code: null } }));
    return openaiError(reply, 502, `moderation failed: ${e.message}`, "upstream_error");
  }
});

// ---------------------------------------------------------------------------
// Images — emulated: the model writes SVG. b64_json always available; "url"
// response_format serves the SVG from this shim (localhost reachability only).
// ---------------------------------------------------------------------------
async function generateImage(promptText) {
  const { text } = await generateOne({
    messages: [{ role: "user", content: `You are an SVG artist. Produce an SVG image for this request, replying with ONLY the SVG markup (no prose, no fences):\n${promptText}` }],
  }, undefined, `img:${crypto.randomUUID()}`);
  const m = /<svg[\s\S]*<\/svg>/.exec(text)?.[0];
  if (!m) throw new Error("model did not return SVG");
  return m;
}

app.post("/v1/images/generations", async (req, reply) => {
  const { prompt, n: reqN = 1, size, quality, style, background, response_format } = req.body ?? {};
  if (!prompt) return openaiError(reply, 400, "prompt is required");
  const n = Math.min(Math.max(reqN, 1), 4);
  const fullPrompt = [prompt, size && `size ${size}`, quality && `quality ${quality}`, style && `style ${style}`, background && `background ${background}`].filter(Boolean).join("; ");
  try {
    const data = [];
    for (let i = 0; i < n; i++) {
      const svg = await generateImage(fullPrompt);
      if (response_format === "url") {
        const id = `img-${crypto.randomBytes(12).toString("hex")}`;
        fs.writeFileSync(path.join(IMAGES_DIR, `${id}.svg`), svg);
        data.push({ url: `http://${HOST}:${PORT}/v1/images/serve/${id}` });
      } else {
        data.push({ b64_json: Buffer.from(svg).toString("base64"), revised_prompt: prompt });
      }
    }
    const done = cfFlush(reply.raw);
    const payload = { created: Math.floor(Date.now() / 1000), data };
    if (!reply.raw.headersSent) reply.send(payload);
    else reply.raw.end(JSON.stringify(payload));
    done();
    return;
  } catch (e) {
    if (reply.raw.headersSent) return reply.raw.end(JSON.stringify({ error: { message: `image generation failed: ${e.message}`, type: "upstream_error", param: null, code: null } }));
    return openaiError(reply, 502, `image generation failed: ${e.message}`, "upstream_error");
  }
});
app.get("/v1/images/serve/:id", async (req, reply) => {
  const fp = path.join(IMAGES_DIR, `${req.params.id}.svg`);
  if (!fs.existsSync(fp)) return openaiError(reply, 404, "image not found");
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, { "Content-Type": "image/svg+xml", ...CORS_HEADERS });
  fs.createReadStream(fp).pipe(res);
});

// ---------------------------------------------------------------------------
// Assistants + Threads + Runs — in-memory stores; runs execute through the
// shim keyed by thread id (persistent ACP session → real multi-turn).
// ---------------------------------------------------------------------------
const assistants = new Map();
const threads = new Map();
const runs = new Map();

const asstObject = (a) => ({
  id: a.id, object: "assistant", created_at: a.created_at, name: a.name ?? null,
  description: a.description ?? null, model: a.model ?? DEVIN_MODEL,
  instructions: a.instructions ?? null, tools: a.tools ?? [],
  tool_resources: a.tool_resources ?? {}, metadata: a.metadata ?? {},
  temperature: a.temperature ?? null, top_p: a.top_p ?? null, response_format: a.response_format ?? "auto",
});

app.post("/v1/assistants", async (req, reply) => {
  const a = { id: `asst_${crypto.randomBytes(12).toString("hex")}`, created_at: Math.floor(Date.now() / 1000), ...req.body };
  assistants.set(a.id, a);
  return reply.send(asstObject(a));
});
app.get("/v1/assistants", async (_req, reply) =>
  reply.send({ object: "list", data: [...assistants.values()].map(asstObject), first_id: null, last_id: null, has_more: false }));
app.get("/v1/assistants/:id", async (req, reply) =>
  assistants.has(req.params.id) ? reply.send(asstObject(assistants.get(req.params.id))) : openaiError(reply, 404, "assistant not found"));
app.post("/v1/assistants/:id", async (req, reply) => {
  const a = assistants.get(req.params.id);
  if (!a) return openaiError(reply, 404, "assistant not found");
  Object.assign(a, req.body);
  return reply.send(asstObject(a));
});
app.delete("/v1/assistants/:id", async (req, reply) =>
  assistants.delete(req.params.id) ? reply.send({ id: req.params.id, object: "assistant.deleted", deleted: true }) : openaiError(reply, 404, "assistant not found"));

const msgObject = (m) => ({
  id: m.id, object: "thread.message", created_at: m.created_at, thread_id: m.thread_id,
  status: "completed", role: m.role,
  content: [{ type: "text", text: { value: m.text, annotations: [] } }],
  attachments: [], metadata: m.metadata ?? {},
});

function newThread(body = {}) {
  const t = { id: `thread_${crypto.randomBytes(12).toString("hex")}`, created_at: Math.floor(Date.now() / 1000), metadata: body.metadata ?? {}, tool_resources: body.tool_resources ?? {}, messages: [] };
  for (const m of body.messages ?? []) {
    t.messages.push({ id: `msg_${crypto.randomBytes(12).toString("hex")}`, created_at: Math.floor(Date.now() / 1000), thread_id: t.id, role: m.role ?? "user", text: typeof m.content === "string" ? m.content : (m.content ?? []).map((p) => p.text?.value ?? p.text ?? "").join("\n"), metadata: m.metadata ?? {} });
  }
  threads.set(t.id, t);
  return t;
}
const threadObject = (t) => ({ id: t.id, object: "thread", created_at: t.created_at, metadata: t.metadata, tool_resources: t.tool_resources });

app.post("/v1/threads", async (req, reply) => {
  const t = newThread(req.body);
  return reply.send({ ...threadObject(t) });
});
app.post("/v1/threads/runs", async (req, reply) => {
  // create-thread-and-run convenience endpoint
  const t = newThread(req.body.thread);
  const run = await startRun(t, req.body);
  return reply.send(run);
});
app.get("/v1/threads/:id", async (req, reply) =>
  threads.has(req.params.id) ? reply.send(threadObject(threads.get(req.params.id))) : openaiError(reply, 404, "thread not found"));
app.post("/v1/threads/:id", async (req, reply) => {
  const t = threads.get(req.params.id);
  if (!t) return openaiError(reply, 404, "thread not found");
  Object.assign(t.metadata, req.body.metadata ?? {});
  return reply.send(threadObject(t));
});
app.delete("/v1/threads/:id", async (req, reply) =>
  threads.delete(req.params.id) ? reply.send({ id: req.params.id, object: "thread.deleted", deleted: true }) : openaiError(reply, 404, "thread not found"));

app.post("/v1/threads/:id/messages", async (req, reply) => {
  const t = threads.get(req.params.id);
  if (!t) return openaiError(reply, 404, "thread not found");
  const m = { id: `msg_${crypto.randomBytes(12).toString("hex")}`, created_at: Math.floor(Date.now() / 1000), thread_id: t.id, role: req.body.role ?? "user", text: typeof req.body.content === "string" ? req.body.content : (req.body.content ?? []).map((p) => p.text?.value ?? p.text ?? "").join("\n"), metadata: req.body.metadata ?? {} };
  t.messages.push(m);
  return reply.send(msgObject(m));
});
app.get("/v1/threads/:id/messages", async (req, reply) => {
  const t = threads.get(req.params.id);
  if (!t) return openaiError(reply, 404, "thread not found");
  return reply.send({ object: "list", data: [...t.messages].reverse().map(msgObject), first_id: null, last_id: null, has_more: false });
});
app.get("/v1/threads/:id/messages/:mid", async (req, reply) => {
  const t = threads.get(req.params.id);
  const m = t?.messages.find((x) => x.id === req.params.mid);
  if (!m) return openaiError(reply, 404, "message not found");
  return reply.send(msgObject(m));
});

async function startRun(t, body) {
  const a = assistants.get(body.assistant_id);
  if (!a) return { error: `assistant '${body.assistant_id}' not found` };
  const r = {
    id: `run_${crypto.randomBytes(12).toString("hex")}`, object: "thread.run",
    created_at: Math.floor(Date.now() / 1000), thread_id: t.id, assistant_id: a.id,
    status: "queued", model: a.model ?? DEVIN_MODEL, instructions: body.instructions ?? a.instructions ?? null,
    tools: a.tools ?? [], metadata: body.metadata ?? {}, usage: null,
    expires_at: Math.floor(Date.now() / 1000) + 600,
  };
  runs.set(r.id, r);
  (async () => {
    r.status = "in_progress";
    try {
      const msgs = [
        ...(r.instructions ? [{ role: "system", content: r.instructions }] : []),
        // New-thread run: full history; continuing run: only latest user turn
        ...(t.messagesSent ? [{ role: t.messages.at(-1).role === "assistant" ? "user" : t.messages.at(-1).role, content: t.messages.at(-1).text }] : t.messages.map((m) => ({ role: m.role, content: m.text }))),
      ];
      const { text, usage } = await generateOne({ messages: msgs, model: r.model }, undefined, `thread:${t.id}`);
      t.messagesSent = true;
      const reply = { id: `msg_${crypto.randomBytes(12).toString("hex")}`, created_at: Math.floor(Date.now() / 1000), thread_id: t.id, role: "assistant", text: applyPostHoc(text, {}), metadata: {} };
      t.messages.push(reply);
      r.status = "completed";
      r.completed_at = Math.floor(Date.now() / 1000);
      if (usage) r.usage = { prompt_tokens: usage.inputTokens, completion_tokens: usage.outputTokens, total_tokens: usage.totalTokens };
    } catch (e) {
      r.status = "failed";
      r.failed_at = Math.floor(Date.now() / 1000);
      r.last_error = { code: "server_error", message: e.message };
    }
  })();
  return r;
}

app.post("/v1/threads/:id/runs", async (req, reply) => {
  const t = threads.get(req.params.id);
  if (!t) return openaiError(reply, 404, "thread not found");
  if (!t.messages.length) return openaiError(reply, 400, "can't execute run without messages");
  const r = await startRun(t, req.body);
  if (r.error) return openaiError(reply, 404, r.error);
  return reply.send(r);
});
app.get("/v1/threads/:id/runs", async (req, reply) =>
  reply.send({ object: "list", data: [...runs.values()].filter((r) => r.thread_id === req.params.id), first_id: null, last_id: null, has_more: false }));
app.get("/v1/threads/:id/runs/:rid", async (req, reply) => {
  const r = runs.get(req.params.rid);
  if (!r || r.thread_id !== req.params.id) return openaiError(reply, 404, "run not found");
  return reply.send(r);
});
app.post("/v1/threads/:id/runs/:rid/cancel", async (req, reply) => {
  const r = runs.get(req.params.rid);
  if (!r || r.thread_id !== req.params.id) return openaiError(reply, 404, "run not found");
  if (r.status === "queued" || r.status === "in_progress") r.status = "cancelling";
  return reply.send(r);
});
app.get("/v1/threads/:id/runs/:rid/steps", async (_req, reply) =>
  reply.send({ object: "list", data: [], first_id: null, last_id: null, has_more: false }));

// ---------------------------------------------------------------------------
// Conversations — trivial store backing the Responses `conversation` param.
// ---------------------------------------------------------------------------
const convs = new Map();
const convObject = (c) => ({ id: c.id, object: "conversation", created_at: c.created_at, metadata: c.metadata });

app.post("/v1/conversations", async (req, reply) => {
  const c = { id: `conv_${crypto.randomBytes(12).toString("hex")}`, created_at: Math.floor(Date.now() / 1000), metadata: req.body?.metadata ?? {}, items: req.body?.items ?? [] };
  convs.set(c.id, c);
  return reply.send(convObject(c));
});
app.get("/v1/conversations/:id", async (req, reply) =>
  convs.has(req.params.id) ? reply.send(convObject(convs.get(req.params.id))) : openaiError(reply, 404, "conversation not found"));
app.post("/v1/conversations/:id", async (req, reply) => {
  const c = convs.get(req.params.id);
  if (!c) return openaiError(reply, 404, "conversation not found");
  Object.assign(c.metadata, req.body.metadata ?? {});
  return reply.send(convObject(c));
});
app.delete("/v1/conversations/:id", async (req, reply) =>
  convs.delete(req.params.id) ? reply.send({ id: req.params.id, object: "conversation.deleted", deleted: true }) : openaiError(reply, 404, "conversation not found"));
app.get("/v1/conversations/:id/items", async (req, reply) => {
  const c = convs.get(req.params.id);
  if (!c) return openaiError(reply, 404, "conversation not found");
  return reply.send({ object: "list", data: c.items, first_id: null, last_id: null, has_more: false });
});
app.post("/v1/conversations/:id/items", async (req, reply) => {
  const c = convs.get(req.params.id);
  if (!c) return openaiError(reply, 404, "conversation not found");
  c.items.push(...(req.body.items ?? []));
  return reply.send({ object: "list", data: req.body.items ?? [], first_id: null, last_id: null, has_more: false });
});

// ---------------------------------------------------------------------------
// Embeddings — passthrough proxy. Devin exposes no embedding model; when
// EMBEDDINGS_UPSTREAM is set (any OpenAI-compatible endpoint, e.g. Ollama
// :11434/v1), requests proxy there verbatim. Otherwise honest 501.
// ---------------------------------------------------------------------------
const EMB_UPSTREAM = process.env.EMBEDDINGS_UPSTREAM ?? null;
const EMB_KEY = process.env.EMBEDDINGS_KEY ?? null;

app.post("/v1/embeddings", async (req, reply) => {
  if (!EMB_UPSTREAM) {
    return openaiError(reply, 501, "embeddings requires EMBEDDINGS_UPSTREAM (an OpenAI-compatible embeddings endpoint) — the Devin CLI exposes no embedding model", "unsupported_endpoint");
  }
  try {
    const r = await fetch(`${EMB_UPSTREAM}/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(EMB_KEY ? { Authorization: `Bearer ${EMB_KEY}` } : {}) },
      body: JSON.stringify(req.body ?? {}),
      signal: AbortSignal.timeout(60_000),
    });
    return reply.code(r.status).send(await r.json());
  } catch (e) {
    return openaiError(reply, 502, `embeddings upstream failed: ${e.message}`, "upstream_error");
  }
});

// Remaining surface: explicit 501 instead of silent 404. These need
// infrastructure the backend doesn't have (audio models, training, websockets).
for (const p of [
  "/v1/audio/*", "/v1/fine_tuning/*", "/v1/vector_stores/*",
  "/v1/uploads/*", "/v1/realtime/*", "/v1/videos/*",
  "/v1/evals/*", "/v1/containers/*", "/v1/images/edits", "/v1/images/variations",
]) {
  app.all(p, unsupported(p));
}

// JSON catch-alls: unknown routes and body-parse errors must also answer in
// the OpenAI error shape — framework defaults emit HTML/plaintext otherwise.
app.setNotFoundHandler(async (req, reply) =>
  openaiError(reply, 404, `unknown route ${req.method} ${reqPath(req)}`, "not_found"),
);
app.setErrorHandler(async (err, req, reply) => {
  if (reply.raw.headersSent) return reply.raw.end();
  const status = err.statusCode ?? 500;
  const msg = err.code === "FST_ERR_CTP_BODY_TOO_LARGE" ? "request body exceeds 4mb limit"
    : status === 400 && /json/i.test(err.message ?? "") ? "malformed JSON body"
    : err.statusCode ? err.message
    : "internal error";
  return openaiError(reply, status, msg, status >= 500 ? "server_error" : "invalid_request_error");
});

// Warm the shared ACP process's model-options cache in the background so the
// first real request doesn't pay the bootstrap cost.
if (TRANSPORT === "acp") {
  sharedClient.ensureStarted();
  sharedClient.ensureModelOptions().catch(() => {});
}

app.listen({ port: PORT, host: HOST }, (err) => {
  if (err) {
    console.error(`[devin-shim] FATAL: ${err.message}`);
    process.exit(1);
  }
  console.log(`devin-openai-shim listening on http://${HOST}:${PORT}`);
  console.log(`model: ${DEVIN_MODEL} | transport: ${TRANSPORT} | config: ${SHIM_CONFIG} | mode: ${ACP_MODE} | concurrency: ${MAX_CONCURRENT} | auth: ${API_KEYS.size ? `on (${API_KEYS.size} key${API_KEYS.size > 1 ? "s" : ""})` : "off"}`);
});
