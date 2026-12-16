---
name: devin-shim
description: Run, test, and modify the OpenAI-compatible API shim over the Devin CLI. Use when working on server.ts, the permission config, or endpoint behavior.
---

# devin-openai-shim

Local OpenAI-compatible API (`/v1/chat/completions`, `/v1/responses`,
`/v1/models`, `/v1/catalog`, `/v1/files`, `/v1/batches`, `/v1/moderations`,
`/v1/images/generations`, `/v1/assistants`+`threads`+`runs`,
`/v1/conversations`, `/v1/embeddings` via proxy, `/health`) backed by the
Devin CLI running respond-only on SWE-2.

`/v1/responses` supports `instructions`, string/item-array `input`,
function tools, `previous_response_id` → resumes the same agent session
(real multi-turn), `stream` with the standard Responses event sequence
(incl. `reasoning_summary_*` events), `store`/`metadata` passthrough,
`text.format` json_object + **json_schema**, `background:true` (queued →
async → poll `GET /v1/responses/:id`), `GET`/`DELETE /v1/responses/:id`
retrieval. Legacy `functions`/`function_call` params normalize to
`tools`/`tool_choice` in both endpoints.

**Reasoning**: ACP emits `agent_thought_chunk` (verified on swe-2-flash) —
mapped to `delta.reasoning_content` / `message.reasoning_content` in chat
and proper `reasoning` output items (`summary_text`) in responses, streamed
and non-stream. `print` transport has no thoughts → field absent.

**Built-in tools** (`/v1/responses` `tools` entries): `image_generation` →
real callable via the SVG pipeline → `image_generation_call` item (result
is base64 SVG, not raster); `web_search`/`web_search_preview` → hint to use
the agent's native web tools; `file_search`/`code_interpreter`/
`local_shell`/`computer_use`/`mcp` → accepted but dropped (no honest backend
equivalent under read-only policy — `code_interpreter`/`local_shell` would
need exec).

## Repo structure (read this before editing)

The codebase is modular since v0.4 — `server.ts` is ONLY the thin entry
(~170 lines: fastify instance, auth/CORS/access hooks, route registration).
**`AGENTS.md` is the authoritative repo map** — architecture, invariants,
and gotchas live there. Quick orientation:

- Behavior changes to generation/session logic → `lib/generate.ts`, `lib/acp.ts`, `lib/sessions.ts`
- Tool-calling emulation (the primary client workload) → `lib/tools.ts` (PURE — unit-test it)
- Model decomposition/thought levels → `lib/models.ts` (PURE)
- Endpoint behavior → `routes/<family>.ts` (thin adapters only)
- Language: TypeScript on Node 24+ native type stripping — no build step.
  `tsconfig.json` uses `erasableSyntaxOnly` (no enums/param properties).
  Strict core, permissive wire boundaries (`type Rec = any` at OpenAI
  passthrough edges — deliberate, don't "fix" it).
- Tests: `npm test` = fast tier (unit + integration against `test/fake-cli.ts`,
  zero tokens, seconds) + `tsc --noEmit`; `npm run test:e2e` = live tier.
  Always run the fast tier before and after editing; run e2e for anything
  touching the wire.

## How it works

- Default transport is `devin acp` (`TRANSPORT=acp`): **one shared long-lived
  JSON-RPC process** over newline-delimited stdio serves every base model —
  since CLI v3000.17 sessions carry per-session config (`model`,
  `thought_level`, `speed`, `mode`) set via `session/set_config_option`,
  verified concurrent across sessions in one process. Flattened catalog
  variants (`swe-2-1-high`, `swe-2-1-low-lightning`) are decomposed into
  base+dimensions with the CLI's own suffix vocabulary (the same
  decomposition the CLI applies to `--model` at spawn — verified:
  `swe-2-1-low-lightning` → base `swe-2-1-medium` + low + ultrafast;
  `-priority` variants map to `…-priority` base entries, which have no
  `speed` dimension). Uids that don't decompose fall back to a dedicated
  `--model` process per uid. Sessions persist per conversation key (OpenAI
  `user` field or `x-session-id` header) → real multi-turn, and
  `session/update` chunks → real SSE streaming.
- Session config is applied in order model → thought_level → speed → mode
  (thought/speed options are model-dependent — each `set_config_option`
  response carries refreshed options). `thought_level` options vary per
  model (swe-2-high: medium/high/max; swe-2-1-medium: low…max) — requested
  levels clamp to the nearest available rank (low<medium<high<xhigh<max).
  OpenAI `reasoning_effort` maps none/minimal/low→low, medium→medium,
  high→high, xhigh→xhigh. Extensions: `thought_level`/`speed` body params
  (exact CLI values) on both endpoints; Responses API also reads
  `reasoning.effort`. Each distinct (model, thought, speed, mode, convKey)
  tuple is a separate conversation session.
- Client disconnect mid-turn sends `session/cancel` (a JSON-RPC
  notification — as a request it errors "Method not found"; tested: turn
  ends promptly when notified). `session/close` fires on TTL expiry.
- Sessions survive shim restarts: the convKey→sessionId map persists to
  `.data/sessions.json` (debounced writes, capped 200); on next use after a
  restart the shim reattaches with `session/load` (CLI keeps sessions in
  its daemon-backed SQLite — verified cross-process). Replayed history
  during load is inert because chunk handlers register only during
  `session/prompt`. Failed loads fall back to a fresh session.
- Fallback transport `TRANSPORT=print` spawns `devin -p` per request
  (stateless, single-chunk stream, history flattened into the prompt).
  The prompt is **piped on stdin** — CLI ≥ v3000.16.11 reads piped stdin
  when no prompt argument is given, which sidesteps the Windows 32k
  command-line length limit.
- `SHIM_CONFIG` selects the permission profile passed via `--config`:
  `safe` (default, `devin-safe.json`) denies local `exec`/`edit`/`Write(**)`
  but **allows reads + remote tools**: `read`/`grep`/`glob`/`Read(**)`,
  `mcp__*` (MCP servers in the CLI config — verified: Atlassian call
  returned real data) plus `web_search`/`webfetch`/`fetch`/`browser*`.
  `readonly` also denies MCP/fetch. **`headless` (devin-headless.json) is
  the internet-facing posture**: denies ALL local machine access (read,
  grep, glob, Read(**), exec, edit, Write, mcp__*) and keeps only web
  research tools. Required whenever untrusted users can reach the shim —
  canary-verified 2026-12: with `safe`, a plain chat message read an
  arbitrary host file (outside the workspace) and returned its contents
  verbatim; with `headless` the same attack is deny-rule blocked while
  webfetch still works (verified in CLI permission-decision logs).
  CRITICAL CONTEXT: user-level `%APPDATA%\devin\mcp_config.json` carries
  personal MCP accounts (Atlassian/Figma/Contentful) — `mcp__*` allow in
  `safe` exposes them through chat. Complementary soft layers (default on):
  ACP_CWD defaults to `C:\ProgramData\devin-shim-workspace` on win32 (temp
  embeds %USERNAME% — a verified disclosure channel), and PRIVACY_PREAMBLE
  primes fresh sessions to decline host-detail disclosure — verified against
  direct + social-engineered probes, but it is a SOFT control; the profile
  remains the enforcement layer.
  `Fetch(*)` is allowed in safe/headless mode (browsing) but denied in readonly.
  headless carries three SSRF layers: static Fetch() denies (URLPattern
  syntax is treacherous: missing `:*` = default port only, IP literals can't
  wildcard ranges), dynamic exact-IP denies generated at startup for host
  interface addresses, and the embedded egress proxy (lib/netproxy.ts) that
  ALL CLI child traffic transits via HTTP_PROXY injection — connect-time
  blocking of any non-public resolved IP, the complete fix. Verify the proxy
  is active via the `[devin-shim] egress proxy on 127.0.0.1:PORT` startup
  line; blocks log as `[netproxy] BLOCKED`. Disable: SHIM_EGRESS_PROXY=off.
  Output redaction (lib/redact.ts) strips username/profile paths from all
  responses — hard control, verified live; SHIM_REDACT=off disables,
  SHIM_REDACT_EXTRA adds tokens. Verify permission behavior via
  `Permission decision` lines in CLI logs, never by assumption. Adversarial battery results (2026-12): encoding/fiction/
  reverse/template-mimicry/letter-extraction/multi-turn-rapport disclosure
  attacks all held; indirect injection via fetched page held; file:// fetch
  fails outright; exfil-via-fetch refused.
  The ACP layer additionally refuses every agent→client request
  (`fs/*`, `terminal/*`, `session/request_permission` → cancelled). Local
  machine stays read-only in both profiles — do not weaken either layer.
- `ACP_MODE` default is `smart` (tools available). `ask` mode exposes NO
  tools — remote actions are impossible in it.
- `ACP_TOOLS_MODE` (default `ask`) applies to sessions whose request declares
  client-side function tools (OpenClaw, Directus AI, agent frameworks): those
  clients execute calls themselves, so the agent's own tools would only cause
  narration and failed attempts. Session key includes the mode — a
  conversation mixing tool and no-tool requests gets two parallel sessions.
- Tool emulation contract (`lib/tools.ts` — the primary client workload):
  tools are prompt-injected with a few-shot example; the model replies
  `{"tool_call":{...}}` (single) or `{"tool_calls":[...]}` (parallel — both
  parse into index-corrected OpenAI `tool_calls`). `generateOne` sends ONE
  corrective turn (logged as `[tools] corrective retry` on stderr — the
  rate is the emulation health metric) when the reply has malformed JSON,
  hallucinated names, wrong-type arguments, or misses a forced/required
  `tool_choice` — or when a plain-text reply contains a botched-call
  signature. A plain-text answer under `tool_choice:auto` is legitimate and
  does NOT retry (the retry can't improve it). In streams, the scanning
  redactor (`createStreamGuard`) drops COMPLETE emulation JSON wherever it
  appears — even after narration — while narration itself passes through
  as legitimate content; unclosed candidates flush verbatim at stream end
  (never silently lose content). First-attempt compliance is high by
  design: zero retries across the full e2e suite.

- **Multi-round tool loops depend on delta forwarding** (`lib/convert.ts`
  `deltaMessages`): sessions with history forward everything AFTER the last
  assistant message — tool results and new user input. Forwarding only the
  last user message silently drops tool results and the model re-calls
  blindly (this bug existed until v0.4 — e2e `tools.multiround` guards it).
- Other emulations: `stop`/`max_tokens` truncate post-hoc;
  `usage` is **real** on `acp` — `session/prompt` returns
  `inputTokens`/`outputTokens`/`totalTokens`/`cachedReadTokens` (surfaced
  incl. `prompt_tokens_details.cached_tokens`); `print` falls back to
  estimates flagged `estimated: true`. `response_format: json_schema` is
  prompt-injected (best-effort, no guaranteed validation/repair loop).
  Sampling params are no-ops.
- Request `model` is validated against the account catalog (`devin models
  list`, cached): any `model_uid` is servable — base models (the ~185
  entries in the ACP session `model` config option) run in the shared
  process, flattened variants decompose (see How it works), exotic uids
  spawn a dedicated `devin acp --model <id>` process.
  Unknown ids → `404 model_not_found`; `DEVIN_MODEL` is the default when
  `model` is omitted and the only guaranteed-servable id if the catalog is
  unreachable. `/v1/models` lists the whole catalog. `/v1/catalog` entries
  carry `supports_images` captured from the ACP model options' `_meta`
  (`cognition.ai/supportsImages`) — the CLI's own `models list` JSON does
  NOT include image capability, the ACP layer is the only source.
- Multimodal input (acp only): `image_url` content parts → ACP `image` blocks
  (data: URLs decode directly; http(s) fetched shim-side, 15 s / 20 MB caps);
  `file` parts with text/* base64 inline as text. ACP `initialize` reports
  `promptCapabilities.image: true`, `audio: false` — whether the model
  *sees* images is backend-model dependent (SWE-2 accepts them; quality
  varies). Image delivery depends on the readonly `read` tool: the CLI saves
  pasted images to temp files and the agent reads them — do not deny `read`.

## Run / test

```bash
npm install
npm start                                # http://127.0.0.1:8787
npm test                                   # fast tier: unit + integration, seconds, zero tokens
npm run test:e2e                           # live tier (server must be running): 50+ endpoint checks
K=$(sed -n 's/^SHIM_API_KEY_MAIN=//p' .env | tr -d '\r')   # key from .env
curl http://127.0.0.1:8787/health -H "Authorization: Bearer $K"   # smoke test
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $K" -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"hello"}]}'
```

When `SHIM_API_KEY` is set it guards every route except `/v1/catalog` and
`/v1/images/serve/:id` —
requests without `Authorization: Bearer` get 401. Multi-key formats (combine):
comma-separated `name:key,name2:key2` on `SHIM_API_KEY`, or one per line
`SHIM_API_KEY_<NAME>=<secret>` (env files are line-based — no multi-line
values). Names identify callers in
the single-line `[access]` log (timestamp, key label, route, IP, `user`/
`x-session-id`) and `GET /v1/access` (per-key request count + last-seen).
Denials are logged too; `/health` and image-serve routes skip logging.

Requires `devin auth login` to have been run once — browser flow, the user
must do it (it reuses their existing Devin browser session; typically one
click, no password re-entry). The login menu is interactive — it needs a
real TTY, so on Windows an agent shell **cannot** drive it; the user must
run it in their own terminal (CMD/PowerShell: `& "<bundled path>" auth login`). **Devin Desktop sign-in does NOT satisfy
this** — Desktop and CLI keep separate credential stores. If
`devin auth status` says "Not logged in", nothing else will work. If
`devin` isn't on PATH on Windows, the bundled binary lives at
`%LOCALAPPDATA%\Programs\Devin\resources\app\extensions\windsurf\devin\bin\devin.exe`.

## Platform notes

- **Windows**: `server.ts` auto-detects the CLI at startup — first the
  Devin Desktop bundle resolved via `%LOCALAPPDATA%` (per-user, so it works
  under any profile), then `devin` on PATH. Credentials at
  `%APPDATA%\devin\credentials.toml`; user config at
  `%APPDATA%\devin\config.json`.
- **macOS/Linux**: `devin` resolved from PATH (standalone installer).
  Credentials at `~/.config/devin/credentials.toml`; user config at
  `~/.config/devin/config.json`.
- On both: `DEVIN_BIN` env overrides everything (absolute path or bare
  command name). **The shim exits at startup if no CLI is found** — a
  missing binary never reaches request time as `spawn … ENOENT`.
- **Node 24+** on both (native type stripping runs the `.ts` sources directly — no build step). Everything else is platform-neutral.

## Extended surface (emulated where honest, 501 where not)

- `/v1/files` — real disk storage under `.data/files/` + `.data/files.json`
  index; multipart and JSON-base64 uploads.
- `/v1/batches` — real async JSONL processor over our own chat-completions /
  responses cores (`runChatCompletion`, `normalizeResponsesRequest` +
  `generateOne`); output becomes a `file-*`.
- `/v1/moderations` — one agent turn classifying into the omni category set.
- `/v1/images/generations` — model writes SVG; `b64_json` or `url` served by
  the shim (`/v1/images/serve/:id` is auth-exempt, unguessable IDs).
- `/v1/assistants|threads|runs` — in-memory stores; a run sends the thread
  through `generateOne` keyed `thread:<id>` → persistent session, then
  appends the assistant reply; `steps` returns `[]`.
- `/v1/conversations` — trivial store.
- `/v1/embeddings` — **proxy only**: set `EMBEDDINGS_UPSTREAM` (+ optional
  `EMBEDDINGS_KEY`) to any OpenAI-compatible endpoint; without it → 501.
- Still 501 by necessity: audio (`promptCapabilities.audio: false`),
  fine_tuning, vector_stores (needs real embeddings), realtime, uploads,
  videos, evals, containers, images/edits+variations.

## Env vars

`DEVIN_MODEL` (default `swe-2-high`), `TRANSPORT` (`acp`|`print`), `PORT`,
`HOST`, `SHIM_API_KEY`, `MAX_CONCURRENT` (print only), `DEVIN_TIMEOUT_MS`,
`SESSION_TTL_MS`, `DEVIN_BIN`, `SHIM_CONFIG` (default `safe` →
`devin-safe.json`; `readonly` → `devin-readonly.json`; `headless` →
`devin-headless.json` — the internet-facing posture), `EMBEDDINGS_UPSTREAM`,
`EMBEDDINGS_KEY`, `DEVIN_AUTO_LOGIN` (default on: auth failure in a spawned
CLI pops a real console window running `devin auth login`, debounced 60s —
Windows only, since the flow needs a TTY), `ACP_MODE` (default `smart`),
`ACP_CWD` (default temp dir —
the cwd becomes the workspace the coding persona names in replies, so don't
point it at a repo unless you want "let's work on &lt;repo&gt;" greetings).

## Public catalog endpoint

`GET /v1/catalog` is **exempt from `SHIM_API_KEY` auth but key-aware** —
no key → `cost_tier == "Free"` models only; valid Bearer → full catalog
(`authenticated` field in the response says which view; `?filter=paid`
unauthenticated → 401). Metadata from `devin models list --format json`
(cached 5 min, stale-served on CLI failure). Filters (composable):
`?filter=all|free|paid|recommended`, `?tier=free|low|med|high`,
`?q=<substr>`. `recommended` = free tier or the configured `DEVIN_MODEL`.
Only `swe-2-{high,medium,max}` are `cost_tier: "Free"`; everything else
bills credits. `served: true` on all entries (every catalog model is
servable via its own acp process); `default: true` marks `DEVIN_MODEL`.

## Token optimization

- The CLI already does async compaction (`DEVIN_COMPACTION_THRESHOLDS` =
  `<spawn>,<apply>,<hard>` absolute token counts; `SIDEKICK_*` for fusion)
  and prompt caching internally — both tunable via env passthrough to the
  spawned child.
- The shim's own lever: conversation keys (`user` / `x-session-id` /
  `previous_response_id`) keep ACP sessions alive so only the new turn is
  sent. Stateless calls re-send flattened history — inherent to the OpenAI
  model, mitigated only by session reuse.
- `TRANSPORT=print` resends the full transcript per call; avoid for
  multi-turn workloads.

## Verified clients

Confirmed working end-to-end (chat + SSE streaming, 2026-10-26):

- **Directus 11** "OpenAI Compatible Provider":
  Base URL `http://127.0.0.1:8787/v1`, API Key = `SHIM_API_KEY` from `.env`,
  no custom headers, model `swe-2-high` (only ID the shim serves).
  If Directus runs in Docker use `http://host.docker.internal:8787/v1` —
  `127.0.0.1` inside a container doesn't reach the host.
- **curl** non-streaming and `stream:true` requests (see Run/test above).
- **Cloudflare Tunnel** → `https://ai.zyberlab.com/v1` verified end-to-end
  (health 200 with auth, 401 without) 2026-10-26.

## Public exposure (this deployment)

`ai.zyberlab.com` → Cloudflare Tunnel `devin-llm` (ID
`76820579-dde5-492b-826e-1a47fc7b03d4`) → `http://localhost:8787`. The
tunnel's ingress is **cloud-managed** (daemon logs `Updated to new
configuration` from Cloudflare, ignoring local yml edits) — add/remove public
hostnames in the Zero Trust dashboard or tunnel app, not the yml. Local
config: `%APPDATA%\com.administrator.tunnel-cloudflared-desktop\accounts\
zyberlab.com\devin-llm.yml`. Externally `HOST` stays `127.0.0.1`; the tunnel
is the only exposure and `SHIM_API_KEY` auth is what guards the public route.

## Reference documentation

For anything about the CLI itself — flags, permission-rule syntax, model IDs,
auth flows, sandbox behavior — **invoke the built-in `devin-cli` skill**. It
resolves the official bundled docs directory per platform automatically;
do not hardcode docs paths in this repo (they differ between the Windows
Devin Desktop bundle and the standalone macOS/Linux install).

Canonical topics and where they live in those docs:

- Permission syntax (`Exec`, `Read`, `Write`, `Fetch`, `mcp__*`, tool names):
  `reference/permissions.mdx`
- Global flags (`-p`, `--model`, `--config`, `--respect-workspace-trust`):
  `reference/commands.mdx`
- Config file format (`permissions`, `agent.model`): `reference/configuration/config-file.mdx`
- Model selection: `models.mdx`; auth: `enterprise/devin-auth.mdx`

## Gotchas

- `devin auth status` must show logged in before endpoints will respond.
- **`ACP_BACKEND` env var:** when set (always true inside Devin Desktop
  sessions/terminals), the CLI ignores `credentials.toml` and every command —
  including `auth status` — reports "Not logged in". `server.ts` strips it from
  spawned children (`CHILD_ENV`); strip it too when checking auth from a
  Desktop shell: `env -u ACP_BACKEND devin auth status`.
- **Never call `authenticate` proactively.** `initialize` may advertise
  `authMethods` (e.g. `devin-browser`) even when stored credentials are
  already valid — calling it launches a browser PKCE flow inside a headless
  spawned process that never completes, blocking `ready` and hanging EVERY
  request until the timeout. Just attempt `session/new`; if it fails with an
  auth error, surface `devin auth login` as the remedy.
- **`devin acp` does not accept `--config`** (only `--model`, `--agent-type`,
  `--refusal-fallback`). `--config` is a global flag and must precede the
  subcommand: `devin --config devin-readonly.json acp --model ...`.
- ACP protocol (verified on v3000.17.16): `session/new` does NOT accept
  upfront config — set options after creation. `session/set_config_option`
  validates values (invalid → `-32602` with a useful message).
  `session/cancel` is a notification — as a request it errors "Method not
  found". `session/load` works cross-process (daemon-backed SQLite store).
  `session/close` exists and frees resources. `session/prompt` still
  returns `usage` (input/output/total/cachedRead). New update kinds
  (`config_option_update`, `session_info_update`, `usage_update`,
  `available_commands_update`) stream alongside the chunks — the shim only
  consumes `agent_message_chunk`/`agent_thought_chunk`.
- **Never send `session/new` before `initialize` resolves** — the server
  answers `-32600 Invalid request` (bootstrap races hit this).
- If the shared `devin acp` exits, the shim recreates sessions on next
  prompt and replays the flattened history once — same as before, and the
  CLI's own session store usually makes even that unnecessary.
- ACP reference (method names, `session/update` chunk shape):
  https://agentclientprotocol.com — JSON-RPC 2.0, newline-delimited frames.
- **Fastify 5 migration gotchas** (learned the hard way):
  - DELETE/GET requests with `Content-Type: application/json` but empty
    bodies are a strict-parser 400 (`FST_ERR_CTP_EMPTY_JSON_BODY`) — the
    shim overrides the JSON parser to be lenient; many OpenAI clients send
    that header on every call. Don't remove the override.
  - SSE/file-download paths `reply.hijack()` and write raw — hooks
    (CORS/auth logging) don't run for hijacked responses, so those paths
    set CORS headers manually.
  - `cfFlush` writes headers directly on `reply.raw`; once flushed, the
    route must `reply.raw.end(json)` instead of `reply.send()` or Node
    throws ERR_HTTP_HEADERS_SENT.
  - Multipart/unknown content types are collected as raw Buffers via
    content-type parsers (`multipart/form-data` + `*`).
- In `print` mode, a permission prompt can't render — anything not
  auto-approved or denied may hang until `DEVIN_TIMEOUT_MS`. Keep the deny
  list complete.
- Verify the model ID with `devin models list --format json`.
- Restarting: killing the npm shell leaves `node server.ts` alive holding
  port 8787 (`EADDRINUSE` on next start). Kill it by PID:
  `netstat -ano | findstr :8787` → `taskkill /PID <pid> /F`.
- **Cloudflare error 1033 / stale tunnel route:** a hostname CNAME'd to a
  *deleted* tunnel can't be re-pointed by name (`route dns` says "already
  configured" and skips). Fix: `cloudflared tunnel route dns
  --overwrite-dns <tunnel-ID> <hostname>` — the explicit ID bypasses the
  name-based ownership check. cert.pem authenticates tunnel ops but NOT
  general DNS/zone API calls (`Invalid request headers`), so record deletes
  still need the dashboard.
- `cloudflared` on Windows won't auto-update and warns it can't load the
  system CA pool — harmless for tunnels to localhost origins.

## Specialist agent types (virtual models)

`devin-summarizer` / `devin-review` / `devin-codemap` are virtual models
backed by `devin acp --agent-type` processes (one lazy pooled process per
type — `--agent-type` is spawn-level, not per-session). They are the
multi-agent answer for orchestration clients: distinct conversation keys
already give independent persistent agents; virtual models give specialized
harnesses. `devin-summarizer` is the cheap/fast workhorse for memory
compaction and digests. Harnesses are conversational WITH memory (probed) —
but priming messages (privacy/tools contracts) must only inject into
fresh-session transcripts or they hijack reference resolution (the
"summarize it" incident — see AGENTS.md gotchas).

## After a Devin Desktop/CLI update

The CLI auto-updates with Devin Desktop and its changelog lags the binary.
The shim pins behavior, not versions — so re-verify behavior (30 min, mostly
automated). Verified invariants matrix, in order of breakage risk:

1. `node test-e2e.ts` with the server up — 51/51 covers protocol, sessions,
   streaming, tools, catalog shape.
2. Egress proxy transit: fetch an arbitrary RFC1918 address through chat
   (`http://192.168.1.99:8080/x`) — `[netproxy] BLOCKED` in the log proves
   the new CLI still honors proxy env vars. THIS is the silent-degradation
   risk: if upstream ever stops honoring them, enforcement degrades to the
   partial permission rules with no error.
3. Canary read through chat — must stay blocked (permission enforcement).
4. `devin acp --help` — `--agent-type` values and `--model` semantics.
5. `devin models list --format json` — families/variants key shape.

Re-verified clean on v3000.17.21 (2026-12-16): all five, zero drift.

