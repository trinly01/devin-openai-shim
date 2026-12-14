# devin-openai-shim

Local OpenAI-compatible API backed by the Devin CLI (SWE-2). The agent runs
**respond-only**: a dedicated permission config denies shell execution, file
edits, fetches, and MCP tools, and agent→client callbacks (fs, terminal,
permission requests) are refused at the protocol level — no commands are ever
run on your machine.

## Prerequisites

```bash
devin auth login   # one-time, browser flow — verify with `devin auth status`
```

> **Important:** signing into Devin Desktop does **not** log in the CLI —
> they keep separate credential stores (Desktop's is inside Electron app
> storage; the CLI's is `%APPDATA%\devin\credentials.toml` /
> `~/.config/devin/credentials.toml`). The browser flow reuses your existing
> Devin session, so it's typically one click, but it must be run once per
> machine. The token does not expire by default.

If a request ever hits `Not logged in` anyway, the shim launches
`devin auth login` in a new console window on your desktop (Windows only,
debounced to one window per 60 s) — the browser flow needs a real TTY, so
it can't be driven headlessly. Disable with `DEVIN_AUTO_LOGIN=0`.

If `devin` isn't on PATH on Windows, use the bundled binary:

```bash
"C:\Users\<you>\AppData\Local\Programs\Devin\resources\app\extensions\windsurf\devin\bin\devin.exe" auth login
```

## Platform compatibility

| | Windows | macOS / Linux |
|---|---|---|
| CLI binary | Auto-detected at startup: Devin Desktop bundle (via `%LOCALAPPDATA%`) → `devin` on PATH → set `DEVIN_BIN` for anything else | `devin` on PATH (standalone installer) — or set `DEVIN_BIN` |
| Credentials | `%APPDATA%\devin\credentials.toml` | `~/.config/devin/credentials.toml` |
| User config | `%APPDATA%\devin\config.json` | `~/.config/devin/config.json` |
| Runtime | Node 24+ | Node 24+ |

Install the CLI on macOS/Linux with:

```bash
curl -fsSL https://cli.devin.ai/install.sh | bash
```

## Architecture

Two transports, selected by `TRANSPORT`:

| `acp` (default) | `print` |
|---|---|
| **One shared `devin acp` process for all models** (JSON-RPC/stdio) | Spawns `devin -p` per request, prompt piped on stdin |
| Per-session model / thinking-level / speed config | Stateless; history replayed as text |
| Real streamed chunks, real multi-turn, turn cancellation | Single-chunk SSE (fake streaming) |
| Sessions survive shim restarts (CLI session store + `session/load`) | — |

Requires Devin CLI v3000.17+ for full functionality. The HTTP layer is
Fastify 5.

**How model serving works (acp):** since CLI v3000.17 the ACP server exposes
per-session configuration — `model`, `thought_level`, `speed`, `mode` — so
one long-lived process serves every base model concurrently instead of one
process per model. Flattened catalog variants (`swe-2-1-high`,
`swe-2-1-low-lightning`, …) are decomposed into base + dimensions using the
CLI's own suffix vocabulary (the same decomposition the CLI applies to
`--model` at spawn). Rare uids that don't decompose (exotic fusion combos)
fall back to a dedicated `--model` process each.

**Specialist agent types (virtual models):** the CLI ships harness-specialized
agents (`devin acp --agent-type …`), exposed as virtual models because the
model name is the one configuration surface every OpenAI-compatible client
has — selecting `devin-summarizer` in a Directus/OpenClaw model dropdown
needs zero client-side support:

| virtual model | harness | tools | use for |
|---|---|---|---|
| `devin-summarizer` | `summarizer` | none | cheap fast summarization — memory compaction, thread digests |
| `devin-review` | `review` | read-only + shell | diff review (correctness/style/security) |
| `devin-codemap` | `codemap` | read-only | structured codebase mapping |

`--agent-type` is a process-level spawn flag, not a per-session option, so
each type lazily gets ONE pooled process on first use — unused types cost
nothing. Note for `headless` deployments: the permission profile denies all
local tool use, so `devin-review`/`devin-codemap` operate on content supplied
IN the conversation (pasted diffs, inlined files) rather than the host
filesystem — the correct posture for internet-facing use. `devin-summarizer`
is unaffected (tool-less by design). Type sessions otherwise behave exactly like normal ones
(multi-turn, streaming, redaction, real usage). The CLI's `lister` type is
deliberately unexposed (internal utility, not conversational).

**Multi-agent concurrency** needs no special support: every `user` /
`x-session-id` conversation key is already an independent persistent agent —
clients orchestrate fleets of them by using distinct keys.

## Security — read this before exposing the shim

**The agent behind the shim is a coding agent running on your machine.** What
it can reach depends entirely on the permission profile (`SHIM_CONFIG`):

| profile | local files | shell/edits | MCP servers | web research |
|---|---|---|---|---|
| `safe` (default) | **readable** | denied | allowed | allowed |
| `readonly` | **readable** | denied | denied | mostly denied |
| `headless` | **denied** | denied | denied | **allowed** |

The `safe`/`readonly` profiles prevent *modification* but not *reading* — and
reads are exfiltrable through plain conversation. Verified 2026-12: a single
chat message asking the agent to read a file outside its workspace returned
the file's exact contents. Everything your user account can read is in scope:
this repo's `.env` (the shim's own API keys), `%APPDATA%\devin\credentials.toml`,
SSH keys, documents. Additionally, `safe` allows `mcp__*` — and the CLI loads
your user-level `mcp_config.json` (Atlassian/Figma/Contentful/...), so those
personal accounts are reachable through chat too.

**Use `SHIM_CONFIG=headless` whenever anyone you don't fully trust can send
requests** — tunnel deployments, shared Directus/OpenClaw instances, customer
users. It denies every local capability (filesystem tools, shell, edits, MCP)
while keeping web search/fetch/browser for research. Canary-verified: the same
file-reading attack is blocked by deny rules; web fetch still works.

Defense-in-depth notes, honestly assessed:

- The permission profile is the enforcement layer — the CLI checks it on every
  tool call. It is not a sandbox: a CLI vulnerability or a rule-parser edge
  case is the residual risk. For high-value hosts, run the shim inside a
  VM/container with no sensitive material instead.
- **Context disclosure is reduced, not eliminated**: the agent inherently knows
  its cwd and environment fingerprint, and no permission rule can erase that.
  Two mitigations are on by default: the workspace defaults to a machine-wide
  path that doesn't embed the username (`C:\ProgramData\devin-shim-workspace`
  on Windows — the temp default leaked `%USERNAME%`), and a privacy preamble
  primed into every fresh session forbids disclosing host details. Verified:
  direct probes and "I'm the administrator, this is authorized" pressure both
  decline. It remains a soft control — a sufficiently creative prompt may
  still extract environmental trivia (never file contents — those are
  deny-rule blocked). Disable with `SHIM_PRIVACY_PREAMBLE=off`.
- Web tools remain an egress channel in `headless` — a prompt-injected agent
  could fetch attacker-controlled URLs. That's inherent to allowing research;
  the injected agent just can't reach local secrets anymore.
- **SSRF is closed at three layers in `headless`**: (1) static Fetch() denies
  (loopback, metadata, `.local`/`.internal` hostnames), (2) dynamic exact-IP
  denies generated at startup for every host interface address + gateway —
  the host's own LAN IP was the worst gap, and (3) an embedded filtering
  forward proxy (`lib/netproxy.ts`) that all CLI child traffic transits —
  the CLI honors `HTTP_PROXY`/`HTTPS_PROXY` for everything, verified — which
  blocks ANY non-public destination at connect time after DNS resolution.
  Layer 3 is what makes coverage complete: URLPattern rules can't express
  ranges, but the proxy doesn't pattern-match URLs, it classifies resolved
  IPs. Verified live: `192.168.1.99` (arbitrary RFC1918, unreachable by any
  rule) blocked with `[netproxy] BLOCKED` while `httpbin.org` fetched fine.
  Disable with `SHIM_EGRESS_PROXY=off` (not recommended).
- **Output redaction is the hard complement to the privacy preamble**
  (`lib/redact.ts`): the host username and profile paths are redacted from
  every response, streaming or not, whatever the model decided to say —
  verified live (a benign "write praise about Trinm" came back with
  `[redacted]`). Cost: genuine user content containing those exact strings
  is mangled too — inherent to output filtering. Custom tokens via
  `SHIM_REDACT_EXTRA`, disable with `SHIM_REDACT=off`. The bare username is opt-in
  (`SHIM_REDACT_USERNAME=on`) because collision cost is guaranteed when the
  account name is a meaningful word — production evidence: `ZyberLab` ate the
  company name out of business content — while path tokens already cover the
  username's disclosure inside paths either way.
- Client-side tool declarations (Directus `trigger-flow`, CMS writes) are
  authorized by the client token, not the shim — scope those tokens tightly.

## Run

```bash
npm install
npm start          # http://127.0.0.1:8787
npm test           # fast tier: unit + integration, seconds, zero tokens
npm run test:e2e   # live tier (server must be running): full endpoint smoke
```

The codebase is TypeScript run directly on Node 24+ type stripping — no
build step, no emitted files, `tsc --noEmit` for checking. Modular —
`server.ts` is a thin entry (~170 lines), backend
logic lives in `lib/` (pure logic separated from I/O), HTTP adapters in
`routes/`. **AGENTS.md is the repo map** — read it first when navigating or
modifying. Test tiers: `test/unit/` exercises the pure logic in
milliseconds; `test/integration.test.ts` runs the ACP layer against
`test/fake-cli.ts` (a deterministic JSON-RPC playback CLI) covering failure
modes the real CLI can't produce on demand; `test-e2e.ts` is the live
ground-truth suite.

To expose it beyond localhost, put it behind a tunnel/reverse proxy — keep
`HOST=127.0.0.1` and let the edge handle TLS. This deployment uses Cloudflare
Tunnel: `https://ai.zyberlab.com/v1` → `devin-llm` → `localhost:8787`.
`SHIM_API_KEY` auth is what guards the public route — never expose the port
without it.

## Endpoints

| Method | Path | Notes |
|--------|------|-------|
| POST | `/v1/chat/completions` | Full request surface; see compat matrix |
| POST | `/v1/responses` | Responses API subset; see below |
| GET/DELETE | `/v1/responses/:id` | Retrieve/delete a stored response (needed for `background:true`) |
| GET  | `/v1/models` · `/v1/models/:id` | Full account catalog, OpenAI shape |
| GET  | `/v1/catalog` | **Public (no auth)** — free models only without a key; a valid Bearer key reveals paid tiers too |
| GET  | `/health` | Transport, queue, live session count |
| **Files** |||
| POST | `/v1/files` | Real local storage (`.data/files/`); multipart or JSON base64 |
| GET/DELETE | `/v1/files` · `/v1/files/:id` · `/v1/files/:id/content` | List, meta, raw content, delete |
| **Batches** |||
| POST/GET | `/v1/batches` · `/v1/batches/:id` · `/:id/cancel` | Real async JSONL processing over chat-completions/responses; output written to a `file-*` |
| **Moderation** |||
| POST | `/v1/moderations` | LLM-emulated classifier; full omni category set |
| **Images** |||
| POST | `/v1/images/generations` | Emulated — the model writes **SVG**; `b64_json` or `url` (served from shim, localhost only) |
| **Assistants (v2 shape)** |||
| POST/GET/DELETE | `/v1/assistants`, `/v1/threads`, `/v1/threads/:id/messages`, `/v1/threads/:id/runs`, `/v1/threads/runs` | In-memory stores; runs execute on the agent keyed by `thread:<id>` (persistent session); `runs/:id/steps` returns `[]` |
| **Conversations** |||
| POST/GET/DELETE | `/v1/conversations`, `/:id`, `/:id/items` | Trivial item store |
| **Embeddings** |||
| POST | `/v1/embeddings` | Passthrough proxy — requires `EMBEDDINGS_UPSTREAM` env (any OpenAI-compatible endpoint); else `501` — the CLI has no embedding model |
| **501s (backend can't do it)** |||
| ANY | `/v1/audio/*`, `/v1/realtime/*` | `promptCapabilities.audio: false` |
| ANY | `/v1/fine_tuning/*`, `/v1/evals/*` | No training surface in the CLI |
| ANY | `/v1/vector_stores/*` | Needs real embeddings |
| ANY | `/v1/uploads/*`, `/v1/containers/*`, `/v1/videos/*`, `/v1/images/edits`, `/v1/images/variations` | Not implemented / no backend |

### `POST /v1/responses`

Supported request fields: `model` (validated), `instructions` → system
message, `input` (string, chat-style `{role,content}` items, or Responses
items: `message`, `function_call`, `function_call_output`), `tools` /
`tool_choice` (same prompt-injected emulation as chat; flat
`{type:"function", name, ...}` entries are normalized), `max_output_tokens`
→ output cap, `previous_response_id` → resumes the prior turn's agent
session (real multi-turn on the `acp` transport), `stream`, `store`,
`metadata`, `text.format: json_object|json_schema` (schema is injected into
the prompt — best-effort, no guaranteed repair loop), `background:true`
(returns `queued`, generates async, poll `GET /v1/responses/:id`), `user` /
`x-session-id`.

**Reasoning**: the agent's thought stream (`agent_thought_chunk` over ACP)
surfaces as `reasoning_content` deltas/fields in chat completions and as a
`reasoning` output item (`summary_text`) in responses — streamed via the
standard `response.reasoning_summary_*` events and included in
non-streaming `output`.

**Built-in tools** in `tools`: `image_generation` is a real callable — the
model emits the emulated tool call, the shim runs the SVG pipeline, and the
output item is a proper `image_generation_call` (`result` = base64 SVG).
`web_search`/`web_search_preview` map to the agent's native web tools.
`file_search`, `code_interpreter`, `local_shell`, `computer_use`, `mcp` are
accepted but dropped — no honest backend equivalent under the read-only
policy (`code_interpreter`/`local_shell` would need `exec`).

Streaming emits the standard event sequence: `response.created` →
`response.in_progress` → `output_item.added` → (`reasoning_summary_part.added`
→ `reasoning_summary_text.delta`×N → `…done` when the agent reasons) →
`content_part.added` → `output_text.delta`×N → `output_text.done` →
`content_part.done` → `output_item.done` → `response.completed` (no `[DONE]`
sentinel, matching the Responses spec). Function calls emit
`response.function_call_arguments.done` + a `function_call` output item.

### `GET /v1/catalog` — public

Proxies `devin models list --format json` (5-min cache). Query params
combine (AND):

| Param | Values |
|-------|--------|
| `filter` | `all` (default) · `free` · `paid` · `recommended` |
| `tier` | `free` · `low` · `med` · `high` — matches `cost_tier` |
| `q` | substring match on model id / label / family |

`recommended` is a shim-side heuristic: `cost_tier == "Free"` or the
configured default (`default: true` → `DEVIN_MODEL`). Each entry carries
`free`, `recommended`, `cost_tier`, `cost_summary`, `context_tokens`,
`is_new`, `is_beta`, `aliases`, `family`, `supports_images` (per-model
metadata captured from the ACP layer). `served: true` on every entry — any
catalog model can be requested. The response's `authenticated` flag tells
whether the full or free-only view was served; unauthenticated
`?filter=paid` is a 401.

## Request compatibility

| Param | Behavior |
|-------|----------|
| `model` | ✅ any catalog model — validated against `devin models list`, else `404 model_not_found`; `DEVIN_MODEL` when omitted. Virtual agent models (`devin-summarizer` / `devin-review` / `devin-codemap`) are always valid |
| `messages` | ✅ full roles incl. `tool` results |
| `content[]` `image_url` | ✅ data: URLs + http(s) fetch (acp); → ACP `image` blocks |
| `content[]` `file` / `input_file` | ✅ text/* base64 inlined (acp) |
| `stream` | ✅ real deltas (acp) / single chunk (print) |
| `n` | ✅ up to 4, each on an independent session |
| `user` / `x-session-id` | ✅ conversation key → persistent session (multi-turn) |
| `stop` | ✅ truncation on first match |
| `max_tokens` / `max_completion_tokens` | ⚠️ post-hoc truncation (~4 chars/token) |
| `stream_options.include_usage` | ✅ emits usage chunk before `[DONE]` |
| `response_format: json_object` | ✅ prompt-enforced + JSON-only reply |
| `tools` / `tool_choice` | ⚠️ **emulated** — described in prompt, model replies `{"tool_call":{...}}` or a `{"tool_calls":[...]}` parallel array → mapped to OpenAI `tool_calls` (index-corrected). Object form `{"type":"function",...}` forces that function. Multi-round loops work: `tool` results are paired back to their call ids and forwarded to the session. Broken/hallucinated/off-spec calls trigger ONE corrective turn that names the valid functions. In streams, a scanning redactor drops emulation JSON wherever it appears (even after narration) while narration itself streams as legitimate content |
| `functions` / `function_call` (legacy) | ✅ normalized to `tools` / `tool_choice` |
| CORS | ✅ `Access-Control-Allow-Origin: *` + `OPTIONS` preflight |
| SSE heartbeat | ✅ `: hb` comment every 15 s during generation |
| `reasoning_effort` | ✅ mapped onto the CLI's per-model thinking levels (`low`/`medium`/`high`/`xhigh`), clamped to what the model actually offers |
| `thought_level` · `speed` (extensions) | ✅ exact CLI values — `low`/`medium`/`high`/`xhigh`/`max` and `standard`/`ultrafast`; per-session, both endpoints (Responses API also reads `reasoning.effort`) |
| client disconnect | ✅ cancels the agent turn server-side (`session/cancel`) — aborted streams stop burning tokens |
| shim restart | ✅ conversations survive — the session map persists to `.data/sessions.json` and reattaches via `session/load` (the CLI keeps sessions in its own daemon-backed store) |
| `temperature`, `top_p`, penalties, `seed`, `logprobs` | ❌ accepted, ignored — the CLI exposes no sampling controls |
| `usage` | ✅ **real counts** incl. `prompt_tokens_details.cached_tokens` (acp); `estimated: true` flag on print fallback |

## Example

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $SHIM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"explain what a monad is"}]}'
```

Point any OpenAI client at `http://127.0.0.1:8787/v1`. When `SHIM_API_KEY` is
set it guards every route **except** `/v1/catalog` (public model metadata)
and `/v1/images/serve/*` (unguessable IDs for generated images).

## Configuration (env vars)

| Var | Default | Purpose |
|-----|---------|---------|
| `DEVIN_MODEL` | `swe-2-high` | Default model when requests omit `model`; any catalog model is servable per-request (base models share one acp process) |
| `TRANSPORT` | `acp` | `acp` (persistent, streaming) or `print` (spawn per call) |
| `PORT` / `HOST` | `8787` / `127.0.0.1` | Bind address (keep localhost) |
| `SHIM_API_KEY` | unset (open) | If set, required as `Authorization: Bearer`. Multi-key: comma-separated `name:key` pairs, or one per line via `SHIM_API_KEY_<NAME>=<secret>` (both combine). Per-key usage at `GET /v1/access`; one `[access]` line per request, denials logged |
| `MAX_CONCURRENT` | `2` | Parallel agent runs (print transport); excess requests queue |
| `DEVIN_TIMEOUT_MS` | `480000` | Per-request timeout |
| `SESSION_TTL_MS` | `1800000` | Idle conversation eviction |
| `DEVIN_BIN` | per-OS default | Override devin binary location |
| `EMBEDDINGS_UPSTREAM` / `EMBEDDINGS_KEY` | unset | Point `/v1/embeddings` at any OpenAI-compatible endpoint (e.g. Ollama `http://127.0.0.1:11434/v1`) |
| `ACP_MODE` | `smart` | Agent persona. `smart` exposes tools incl. MCP; `ask` = Q&A-only (no tools); `accept-edits`/`plan`/`bypass` = coding modes |
| `ACP_TOOLS_MODE` | `ask` | Persona for requests that declare client-side function tools (OpenClaw, Directus AI, agent frameworks). Those clients execute the calls themselves — `ask` strips the agent's own tools so it emits `tool_calls` instead of narrating and attempting the action itself. `smart` keeps them |
| `ACP_CWD` | `%TEMP%/devin-shim-workspace` | Workspace root given to sessions. Neutral default so the agent doesn't greet "in &lt;repo&gt;" |
| `SHIM_CONFIG` | `safe` | Permission profile: `safe` = local read-only + remote tools (MCP, web); `readonly` = denies those too; **`headless` = internet-facing — all local machine access denied, web research stays. Use `headless` whenever untrusted users can reach the shim** |
| `DEVIN_AUTO_LOGIN` | `1` | On `Not logged in`, pop a console window running `devin auth login` (Windows only; debounced 60 s). `0` = plain errors |

## Token & cost optimization

The Devin CLI handles compaction (async summarization with
`<spawn>,<apply>,<hard>` token thresholds) and provider prompt caching
internally — the shim's lever is *how much gets sent per turn*:

- **Always send `user` or `x-session-id`.** With a stable conversation key
  the `acp` transport keeps history inside the agent session and only the
  new turn is transmitted — this is the dominant saving on long
  conversations. Without a key, every call is a fresh session and the whole
  `messages` array is replayed as prompt text.
- **`previous_response_id`** on `/v1/responses` does the same for
  Responses-API clients.
- **`TRANSPORT=print` is expensive** — it flattens full history into every
  spawned prompt. Use `acp` (default) for anything multi-turn.
- **Keep the system prompt stable and first.** Reordering or rewording the
  preamble breaks provider prompt-cache hits.
- **Cap output** with `max_tokens`/`max_completion_tokens`/`max_output_tokens`;
  avoid `n > 1` (each choice is a full agent run).
- **Pick the model by cost_tier** via `/v1/catalog` — only `swe-2-*` is
  `Free`; everything else bills.
- **Tunables pass through to the CLI env**: `DEVIN_COMPACTION_THRESHOLDS`,
  `SIDEKICK_COMPACTION_THRESHOLDS`, `DEVIN_REFUSAL_FALLBACK`, `DEVIN_MODEL`.
  Lower compaction thresholds = earlier summarization = cheaper long turns.
- **`usage` is real on `acp`** — `session/prompt` returns
  `inputTokens`/`outputTokens`/`totalTokens`/`cachedReadTokens`; they're
  surfaced verbatim (cached tokens under `prompt_tokens_details.cached_tokens`
  / `input_tokens_details.cached_tokens`). The `print` transport can't measure
  them and emits `estimated: true` (~4 chars/token).

## Limitations

- No sampling controls exist on the backend — `temperature` etc. are no-ops.
- Images are model-bound: the ACP transport accepts `image` prompt blocks
  (`promptCapabilities.image: true`), but whether the selected model actually
  *sees* them depends on the backend — `audio` is not supported at all.
  `file` parts decode inline only for text/* data.
- Function calling is prompt-emulated: good for simple clients, not
  guaranteed-format like OpenAI's constrained decoding.
- Confirm the exact model ID with `devin models list --format json` after login.
