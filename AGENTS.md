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
the emulation contract lives in `lib/tools.js`.

## Layout

```
server.js            thin entry: fastify instance, CORS/auth/access hooks, route registration
lib/
  config.js          all env parsing + permission-profile staging (imports exit on fatal misconfig)
  cli.js             binary resolution, spawn helper, CHILD_ENV, auth recovery
  models.js          PURE — thought levels, effort mapping, uid decomposition
  tools.js           PURE — tool preamble, multi-call parse/validate, stream redactor
  convert.js         PURE — transcript flattening, post-hoc, usage mapping
  catalog.js         `devin models list` fetch/cache, request-model validation
  blocks.js          OpenAI content parts → ACP blocks (image fetch is the only I/O)
  acp.js             AcpClient: JSON-RPC protocol, process pool, session config
  sessions.js        convKey → session map, disk persistence, TTL eviction
  print.js           print transport (devin -p per request, stdin-piped)
  generate.js        generation layer: acpChat, generateOne, corrective retry, choice assembly
  responses.js       Responses-API normalization/assembly + respStore
  images.js          emulated image pipeline (model writes SVG)
  http.js            OpenAI error shape, CORS, SSE/cfFlush/disconnect helpers
routes/              thin Fastify adapters — validation + SSE plumbing only
  chat.js            POST /v1/chat/completions (the money route)
  responses.js       Responses API: sync/stream/background + retrieval
  catalog.js         models, catalog (public), access, health
  files.js           files + batches (share the files index)
  emulated.js        moderations + images
  assistants.js      assistants/threads/runs/conversations
  misc.js            embeddings proxy + explicit 501s
test/
  unit/              node:test, pure logic — milliseconds, no CLI needed
  integration.test.js ACP layer against fake-cli — deterministic failure modes
  fake-cli.mjs       newline-JSON-RPC playback server (the protocol's executable docs)
  e2e.mjs→../test-e2e.mjs  live smoke suite, free-tier models only
```

## Invariants — do not regress

1. **Purity**: `lib/models.js`, `lib/tools.js`, `lib/convert.js` have zero
   I/O and import nothing from the shim. That's what makes them testable in
   milliseconds. Keep them pure.
2. **Spawning**: only `lib/acp.js` and `lib/print.js` spawn processes.
   Only `routes/` touches HTTP. Routes never import each other.
3. **Security**: the machine stays read-only. `devin-safe.json` denies
   `exec`/`edit`/`Write(**)` and the ACP layer refuses every agent→client
   request. `test/unit/security.test.js` asserts this — if you change the
   profiles intentionally, change the test intentionally.
4. **ACP protocol** (verified v3000.17.16): never `session/new` before
   `initialize` resolves; never proactively `authenticate` (headless browser
   flow hangs); `session/cancel` is a notification, not a request; `--config`
   is a global flag preceding the subcommand; `ACP_BACKEND` must be stripped
   from child env.
5. **Tool emulation contract** (`lib/tools.js`): never throws; hallucinated
   names pass through but flag `malformed`; the stream redactor drops only
   COMPLETE well-formed emulation JSON (wherever it appears) and never
   loses or alters other content.
6. Errors always answer in the OpenAI error shape, including framework-level
   failures (that's why the JSON parser is lenient and catch-alls exist).

## Hard-won gotchas

- Fastify rejects empty-body DELETE/GET with `Content-Type: application/json`
  (400) — the lenient parser override in server.js exists for this. Don't remove it.
- Hijacked (SSE/file) responses bypass ALL fastify hooks — CORS headers are
  written inline in lib/http.js. Hooks are not a reliable place for anything
  those responses need.
- The CLI writes state back into `--config` files — the shim hands it a
  disposable copy staged under `.data/`, never the repo's pristine profiles.
- `session/set_config_option` order matters: model first (thought/speed
  options are model-dependent), then thought, speed, mode.
- `/v1/catalog` is intentionally public but shows free tiers only without a key.
- `test-image.mjs` referenced in older notes does not exist — stale IDE tab.
