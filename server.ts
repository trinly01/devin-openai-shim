// server.ts — thin entry point: environment wiring, the Fastify instance,
// cross-cutting hooks (CORS, auth, access log), route registration, and
// startup. ALL endpoint logic lives in routes/, ALL backend logic in lib/ —
// if you're looking for behavior, you're in the wrong file. See AGENTS.md
// for the repo map.
//
// Cross-cutting invariants enforced here:
//  - Every error answers in the OpenAI error shape (framework defaults
//    would emit HTML/plaintext otherwise).
//  - Auth: when keys are configured every route is gated except /v1/catalog
//    (public metadata, free tiers only without a key) and /v1/images/serve/*
//    (unguessable ids). Keys are compared timing-safe and never logged.
//  - Hijacked responses (SSE, file downloads) bypass fastify hooks entirely
//    — those paths write CORS headers manually; see lib/http.ts.

import Fastify from "fastify";
import type { FastifyRequest } from "fastify";
import crypto from "node:crypto";
import { API_KEYS, ACP_MODE, DEVIN_MODEL, HOST, MAX_CONCURRENT, PORT, SHIM_CONFIG, TRANSPORT } from "./lib/config.ts";
import { DEVIN_BIN, DEVIN_NEEDS_SHELL } from "./lib/cli.ts";
import { sharedClient } from "./lib/acp.ts";
import { CORS_HEADERS, openaiError } from "./lib/http.ts";
import chatRoutes from "./routes/chat.ts";
import responsesRoutes from "./routes/responses.ts";
import catalogRoutes from "./routes/catalog.ts";
import filesRoutes from "./routes/files.ts";
import emulatedRoutes from "./routes/emulated.ts";
import assistantsRoutes from "./routes/assistants.ts";
import miscRoutes from "./routes/misc.ts";

// The auth hook stamps the resolved key label onto the request for the
// access-log hook — idiomatic fastify request decoration.
declare module "fastify" {
  interface FastifyRequest {
    __keyLabel?: string;
  }
}

console.log(`[devin-shim] Devin CLI: ${DEVIN_BIN}${DEVIN_NEEDS_SHELL ? " (via shell)" : ""}`);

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
    done(null, JSON.parse(body as string));
  } catch (err) {
    (err as { statusCode?: number }).statusCode = 400;
    done(err as Error);
  }
});

// Multipart uploads arrive as a raw buffer; the files route parses parts out
// of it (OpenAI file uploads are small). Everything else non-JSON is unusual
// for an OpenAI API — collect it as a buffer too rather than 415ing.
for (const type of ["multipart/form-data", "*"]) {
  app.addContentTypeParser(type, function (_req, payload, done) {
    const chunks: Buffer[] = [];
    payload.on("data", (c: Buffer) => chunks.push(c));
    payload.on("end", () => done(null, Buffer.concat(chunks)));
    payload.on("error", done);
  });
}

// Permissive CORS on normal responses — hijacked ones set it manually.
app.addHook("onSend", async (_req, reply) => {
  for (const [k, v] of Object.entries(CORS_HEADERS)) reply.header(k, v);
});

// ---------------------------------------------------------------------------
// Auth + access log
// ---------------------------------------------------------------------------

// Per-key access stats (in-memory; restart resets). One log line per
// authenticated request + one per denial — no per-chunk/body logging.
interface AccessEntry {
  requests: number;
  last_at?: string;
  last_route?: string;
  last_ip?: string;
  last_user?: string | null;
}
const accessLog = new Map<string, AccessEntry>();
const SKIP_LOG = new Set(["/health"]); // monitoring noise

const reqPath = (req: FastifyRequest): string => req.url.split("?")[0];

function recordAccess(label: string, req: FastifyRequest): void {
  const a = accessLog.get(label) ?? { requests: 0 };
  a.requests++;
  a.last_at = new Date().toISOString();
  a.last_route = `${req.method} ${reqPath(req)}`;
  a.last_ip = req.ip;
  a.last_user = (req.body as { user?: string } | undefined)?.user ?? (req.headers["x-session-id"] as string | undefined) ?? null;
  accessLog.set(label, a);
  if (!SKIP_LOG.has(reqPath(req))) {
    console.log(`[access] ${a.last_at} key=${label} ${a.last_route} ip=${req.ip}${a.last_user ? ` user=${a.last_user}` : ""}`);
  }
}

// Returns the configured key's label when the request carries a valid
// `Authorization: Bearer` key, else null. Used both for hard auth gating and
// for catalog's free-vs-paid visibility split. Timing-safe comparison.
function keyLabel(req: FastifyRequest): string | null {
  const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  const tb = Buffer.from(token);
  for (const [k, l] of API_KEYS)
    if (tb.length === k.length && crypto.timingSafeEqual(tb, Buffer.from(k))) return l;
  return null;
}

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

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

chatRoutes(app);
responsesRoutes(app);
catalogRoutes(app, { keyLabel, accessLog });
filesRoutes(app);
emulatedRoutes(app);
assistantsRoutes(app);
miscRoutes(app);

// JSON catch-alls: unknown routes and body-parse errors must also answer in
// the OpenAI error shape — framework defaults emit HTML/plaintext otherwise.
app.setNotFoundHandler(async (req, reply) =>
  openaiError(reply, 404, `unknown route ${req.method} ${reqPath(req)}`, "not_found"),
);
app.setErrorHandler(async (err: Error & { statusCode?: number; code?: string }, req, reply) => {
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
