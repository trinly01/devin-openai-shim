// lib/http.ts — HTTP-layer helpers shared across routes: OpenAI error shape,
// CORS headers, SSE socket ownership, the Cloudflare header flush, and
// client-disconnect cancellation wiring. Nothing here knows about models,
// sessions, or the CLI.
//
// Fastify gotcha encoded here: routes that hijack the socket (SSE, file
// downloads) bypass ALL hooks — that's why every writeHead in this file
// repeats the CORS headers inline instead of relying on the onSend hook.

/** Permissive CORS — the shim binds localhost; this unblocks browser clients. */
export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, x-session-id",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
};

export interface OpenAiErrorBody {
  error: { message: string; type: string; param: null; code: null };
}

export const openaiErrorBody = (message: string, type = "invalid_request_error"): OpenAiErrorBody =>
  ({ error: { message, type, param: null, code: null } });

// Fastify reply/request types are deliberately loose here — routes use the
// raw socket API half the time, and over-typing the boundary buys nothing.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ReplyLike = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ReqLike = any;

export const openaiError = (reply: ReplyLike, status: number, message: string, type = "invalid_request_error") =>
  reply.code(status).send(openaiErrorBody(message, type));

/** 501 handler factory for endpoints the backend can't honestly serve. */
export const unsupported = (name: string) => async (_req: ReqLike, reply: ReplyLike) =>
  openaiError(reply, 501, `${name} is not supported by this shim (backed by Devin CLI)`, "unsupported_endpoint");

/**
 * Cloudflare's free proxy timeout is 100s — a non-stream agent turn can run
 * minutes. If the request is still in flight at 90s, flush headers so the
 * edge sees a started response (524 avoided); the body follows whenever the
 * agent finishes. Returns a cancel fn — call it when the response ends.
 * Errors after the flush degrade to HTTP 200 + error JSON body.
 */
export function cfFlush(rawRes: import("node:http").ServerResponse, ms = 90_000): () => void {
  const t = setTimeout(() => {
    if (!rawRes.headersSent) {
      rawRes.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS });
      rawRes.flushHeaders();
    }
  }, ms);
  t.unref?.();
  return () => clearTimeout(t);
}

/**
 * SSE responses take full ownership of the socket (fastify hijack). Hooks
 * don't run for hijacked replies, so the CORS headers are written inline.
 * Returns the raw response object to write chunks to.
 */
export function sseBegin(reply: ReplyLike): import("node:http").ServerResponse {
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

/**
 * Wire client-disconnect cancellation: when the socket closes mid-turn, send
 * `session/cancel` to the acp process so the agent stops burning tokens.
 * state.inFlight must be cleared by the route when generation finishes
 * normally — otherwise the cancel fires on ordinary connection close.
 */
export function armDisconnectCancel(req: ReqLike, ctrl: { cancel?: (() => void) | null }, state: { inFlight: boolean }): void {
  req.raw.on("close", () => {
    if (state.inFlight) ctrl.cancel?.();
  });
}
