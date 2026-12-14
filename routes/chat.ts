// routes/chat.js — POST /v1/chat/completions: the primary endpoint. Thin
// HTTP adapter over the generation layer; everything OpenAI-shaped lives in
// lib/generate.js + lib/convert.js, everything tool-shaped in lib/tools.js.
//
// Streaming detail: when the client declares tools, content chunks pass
// through a leak guard (lib/tools.js) that withholds output while it could
// still become tool-call JSON — otherwise clients watch raw emulation JSON
// stream past before the final tool_calls delta. Thought chunks are
// unaffected (reasoning never contains call JSON).

import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ChatBody } from "../lib/types.ts";
import { resolveModel } from "../lib/catalog.ts";
import { generateOne, runChatCompletion, buildChoice, normalizeLegacyTools } from "../lib/generate.ts";
import { createStreamGuard } from "../lib/tools.ts";
import { realUsage, estimateTokens } from "../lib/convert.ts";
import { armDisconnectCancel, cfFlush, openaiError, sseBegin } from "../lib/http.ts";

export default function chatRoutes(app: FastifyInstance) {
  app.post("/v1/chat/completions", async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body ?? {}) as ChatBody;
    body.__sessionHeader = req.headers["x-session-id"] as string | undefined;
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return openaiError(reply, 400, "messages is required and must be a non-empty array");
    }
    const mv = await resolveModel(body.model);
    if (mv.error) return openaiError(reply, 404, mv.error, "model_not_found");
    body.model = mv.model;
    normalizeLegacyTools(body);

    const ctrl = {};
    const state = { inFlight: true };
    armDisconnectCancel(req, ctrl, state);
    let heartbeat = null;
    try {
      if (body.stream) {
        const res = sseBegin(reply);
        const id = `chatcmpl-${crypto.randomBytes(12).toString("hex")}`;
        const created = Math.floor(Date.now() / 1000);
        const send = (delta: Record<string, unknown>, finish: string | null = null) =>
          res.write(`data: ${JSON.stringify({
            id, object: "chat.completion.chunk", created, model: body.model,
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`);

        send({ role: "assistant" });
        // SSE comment pings keep the connection alive across proxies while
        // the agent is silent (acp first-token latency can be many seconds).
        heartbeat = setInterval(() => res.write(": hb\n\n"), 15000);
        heartbeat.unref?.();
        const wantsClientTools = body.tools?.length && body.tool_choice !== "none";
        const guard = wantsClientTools ? createStreamGuard() : null;
        const { text, thought, usage } = await generateOne(body, (kind, t) => {
          if (kind === "thought") return send({ reasoning_content: t });
          if (guard) for (const piece of guard.push(t)) send({ content: piece });
          else send({ content: t });
        }, undefined, ctrl);
        if (guard) for (const piece of guard.finish()) send({ content: piece });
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
      const err = e as Error;
      if (reply.raw.headersSent || reply.raw.destroyed) {
        return reply.raw.end(JSON.stringify({ error: { message: err.message, type: "upstream_error", param: null, code: null } }));
      }
      return openaiError(reply, 502, err.message, "upstream_error");
    }
  });
}
