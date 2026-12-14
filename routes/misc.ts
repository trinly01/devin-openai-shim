// routes/misc.js — the embeddings passthrough proxy and the explicit-501
// surface. Every OpenAI endpoint family the backend can't serve answers 501
// with the OpenAI error shape instead of a silent 404 — clients probing
// capabilities get an honest signal.

import { openaiError, unsupported } from "../lib/http.ts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { EMB_KEY, EMB_UPSTREAM } from "../lib/config.ts";

// Wire-boundary resources are dynamic shapes — permissive by design.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rec = any;

export default function miscRoutes(app: FastifyInstance) {
  // Embeddings — passthrough proxy. Devin exposes no embedding model; when
  // EMBEDDINGS_UPSTREAM is set (any OpenAI-compatible endpoint, e.g. Ollama
  // :11434/v1), requests proxy there verbatim. Otherwise honest 501.
  app.post("/v1/embeddings", async (req: FastifyRequest, reply: FastifyReply) => {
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
      return openaiError(reply, 502, `embeddings upstream failed: ${(e as Error).message}`, "upstream_error");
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
}
