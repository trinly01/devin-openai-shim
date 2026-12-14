# AGENTS.md — repo map for AI readers

OpenAI-compatible API shim over the Devin CLI. Read this first; it is the
only file you need to navigate the codebase. Everything here is load-bearing
— the tests enforce the security invariants.

## Commands

```bash
npm start          # run the shim (http://127.0.0.1:8787)
npm test           # fast tier: unit + integration, seconds, zero tokens
npm run test:e2e   # live tier: needs the server running + `devin auth login`; burns free-tier tokens
```

## Architecture in one paragraph

Fastify 5 HTTP layer → thin route adapters → a generation layer that turns
OpenAI request bodies into turns on `devin acp` sessions (JSON-RPC over
stdio). One shared CLI process serves every base model because CLI v3000.17+
exposes per-session config (model/thought_level/speed/mode); flattened
catalog variants decompose into base+dimensions; exotic uids fall back to
dedicated `--model` processes. Sessions persist to `.data/sessions.json` and
reattach after restarts via `session/load` (the CLI keeps them in its own
daemon-backed store). The primary workload is **client-side tool calling**
(OpenClaw/Directus declare function tools and execute them themselves) —
the emulation contract lives in `lib/tools.ts`.

## Layout

```
server.ts            thin entry: fastify instance, CORS/auth/access hooks, route registration
lib/
  config.ts          all env parsing + permission-profile staging (imports exit on fatal misconfig)
  cli.ts             binary resolution, spawn helper, CHILD_ENV, auth recovery
  models.ts          PURE — thought levels, effort mapping, uid decomposition
  agenttypes.ts      PURE — virtual agent-model vocabulary (devin-summarizer et al.)
  tools.ts           PURE — tool preamble, multi-call parse/validate, stream redactor
  convert.ts         PURE — transcript flattening, post-hoc, usage mapping
  catalog.ts         `devin models list` fetch/cache, request-model validation
  blocks.ts          OpenAI content parts → ACP blocks (image fetch is the only I/O)
  acp.ts             AcpClient: JSON-RPC protocol, process pool, session config
  sessions.ts        convKey → session map, disk persistence, TTL eviction
  print.ts           print transport (devin -p per request, stdin-piped)
  generate.ts        generation layer: acpChat, generateOne, corrective retry, choice assembly
  responses.ts       Responses-API normalization/assembly + respStore
  images.ts          emulated image pipeline (model writes SVG)
  http.ts            OpenAI error shape, CORS, SSE/cfFlush/disconnect helpers
  redact.ts          PURE — output redaction: sensitive host substrings never leave
  netproxy.ts        embedded filtering forward proxy (the SSRF-complete layer)
routes/              thin Fastify adapters — validation + SSE plumbing only
  chat.ts            POST /v1/chat/completions (the money route)
  responses.ts       Responses API: sync/stream/background + retrieval
  catalog.ts         models, catalog (public), access, health
  files.ts           files + batches (share the files index)
  emulated.ts        moderations + images
  assistants.ts      assistants/threads/runs/conversations
  misc.ts            embeddings proxy + explicit 501s
test/
  unit/              node:test, pure logic — milliseconds, no CLI needed
  integration.test.ts ACP layer against fake-cli — deterministic failure modes
  fake-cli.ts       newline-JSON-RPC playback server (the protocol's executable docs)
  e2e.ts→../test-e2e.ts  live smoke suite, free-tier models only
```

## Invariants — do not regress

0. **TypeScript, no build step**: sources run on Node 24+ native type
   stripping (`--experimental-strip-types` is default-on). `tsconfig.json`
   sets `erasableSyntaxOnly` — no enums, no parameter properties, no
   namespaces. `npm test` typechecks after running; keep `tsc --noEmit`
   clean. Typing philosophy: core/pure modules are strictly typed; OpenAI
   wire boundaries (routes, emulation stores, e2e assertions) use
   `type Rec = any` deliberately — those payloads are dynamic passthrough
   wire resources, not stable domain models, and pretending otherwise
   produces types that lie.
1. **Purity**: `lib/models.ts`, `lib/tools.ts`, `lib/convert.ts` have zero
   I/O and import nothing from the shim. That's what makes them testable in
   milliseconds. Keep them pure.
2. **Spawning**: only `lib/acp.ts` and `lib/print.ts` spawn processes.
   Only `routes/` touches HTTP. Routes never import each other.
3. **Security**: the machine stays read-only in every profile, and
   internet-facing deployments must use `SHIM_CONFIG=headless`
   (`devin-headless.json`) — `safe`/`readonly` still allow host file reads,
   which are exfiltrable through plain chat (canary-verified). `headless`
   denies all local machine access (fs tools, Read/Write scopes, MCP —
   user-level mcp_config.json carries personal accounts) and keeps only web
   research tools. Context disclosure is mitigated (not eliminated) by a
   username-free workspace default (ProgramData, not temp), the
   PRIVACY_PREAMBLE soft layer primed into fresh sessions, hard output
   redaction (lib/redact.ts — username/paths can never leave, verified live),
   and the egress proxy (lib/netproxy.ts — all CLI child traffic transit-
   filtered at connect time post-DNS-resolution; the only complete SSRF fix
   since URLPattern can't express ranges). The ACP layer additionally
   refuses every agent→client request. `test/unit/security.test.ts` asserts these contracts — if you
   change the profiles intentionally, change the test intentionally.
4. **ACP protocol** (verified v3000.17.16): never `session/new` before
   `initialize` resolves; never proactively `authenticate` (headless browser
   flow hangs); `session/cancel` is a notification, not a request; `--config`
   is a global flag preceding the subcommand; `ACP_BACKEND` must be stripped
   from child env.
5. **Tool emulation contract** (`lib/tools.ts`): never throws; hallucinated
   names pass through but flag `malformed`; the stream redactor drops only
   COMPLETE well-formed emulation JSON (wherever it appears) and never
   loses or alters other content.
6. Errors always answer in the OpenAI error shape, including framework-level
   failures (that's why the JSON parser is lenient and catch-alls exist).

## Hard-won gotchas

- Fastify rejects empty-body DELETE/GET with `Content-Type: application/json`
  (400) — the lenient parser override in server.ts exists for this. Don't remove it.
- Hijacked (SSE/file) responses bypass ALL fastify hooks — CORS headers are
  written inline in lib/http.ts. Hooks are not a reliable place for anything
  those responses need.
- The CLI writes state back into `--config` files — the shim hands it a
  disposable copy staged under `.data/`, never the repo's pristine profiles.
- `session/set_config_option` order matters: model first (thought/speed
  options are model-dependent), then thought, speed, mode.
- Fetch() deny patterns follow WHATWG URLPattern semantics — verified live:
  a pattern without `:*` matches only the protocol's default port, wildcards
  NEVER match inside IP literals (`127.*` is dead text), and numeric-IP
  trickery canonicalizes onto exact-IP rules. `security.test.ts` pins this.
- The CLI log line `Permission decision for tool X: auto-decided ...` is the
  ground truth for whether a rule actually fired — use it when verifying.
- `/v1/catalog` is intentionally public but shows free tiers only without a key.
- Session priming (privacy/tools contracts) injects ONLY into fresh-session
  transcripts. Re-sending priming inside a delta re-injects it as the newest
  content — observed live hijacking reference resolution in the summarizer
  harness ("summarize it" summarized the preamble, not the conversation).
  Clients echoing full history never triggered this; server-continuity
  clients hit it every turn. Turn-level instructions (json format) are the
  exception — they must ride every delta.
- `--agent-type` is a PROCESS-level spawn flag, not a per-session config —
  virtual agent models (lib/agenttypes.ts) therefore pool one process per
  type, lazily. Verified: harnesses are conversational with memory (they are
  not one-shot), follow instructions, and stream normally.
- `test-image.ts` referenced in older notes does not exist — stale IDE tab.
- Streaming redaction holdbacks must be DYNAMIC (longest suffix of pending
  that is a token prefix), never fixed-length: a token straddling the emit
  boundary fragment-leaks under any fixed holdback — fragments reassemble
  downstream into the full secret. Observed in production: redaction worked
  without tools declared and leaked with them, purely because chunking
  differed. `redact.test.ts` sweeps every emit-boundary offset exhaustively.
