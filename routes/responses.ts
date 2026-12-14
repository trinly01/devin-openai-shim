// routes/responses.js — the OpenAI Responses API family: POST /v1/responses
// (sync, stream, background) plus retrieval/deletion for polling. All shape
// normalization lives in lib/responses.js; this file is the HTTP/SSE adapter.
//
// Streaming emits the standard event sequence. Parallel tool calls finalize
// as one function_call item each — the streamed reasoning/message items are
// shared, then every call item closes in output order.

import { resolveModel } from "../lib/catalog.ts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { generateOne } from "../lib/generate.ts";
import {
  buildResponse, normalizeResponsesRequest, resolveBuiltinCalls, respStore, respStoreSet, rid,
} from "../lib/responses.ts";
import type { ResponsesBody } from "../lib/responses.ts";
import { createStreamGuard } from "../lib/tools.ts";
import { armDisconnectCancel, cfFlush, openaiError, sseBegin } from "../lib/http.ts";

// Wire-boundary resources are dynamic shapes — permissive by design.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rec = any;

export default function responsesRoutes(app: FastifyInstance) {
  app.post("/v1/responses", async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body ?? {}) as ResponsesBody;
    const mv = await resolveModel(body.model);
    if (mv.error) return openaiError(reply, 404, mv.error, "model_not_found");
    body.model = mv.model;
    if (body.input === undefined || body.input === null) {
      return openaiError(reply, 400, "input is required");
    }
    const norm = normalizeResponsesRequest(body, req.headers["x-session-id"] as string | undefined);
    if (norm.error) return openaiError(reply, 400, norm.error);
    const { convKey, normBody } = norm;
    if (!normBody!.messages?.length) return openaiError(reply, 400, "input produced no messages");

    const nb = normBody!;
    const respId = rid("resp");
    // Register immediately so GET /v1/responses/:id works while generating.
    const placeholder = buildResponse(respId, "", nb, null, "in_progress");
    placeholder.output = [];
    respStoreSet(respId, convKey, placeholder);

    // background:true — return queued, generate async, poll via GET.
    if (body.background) {
      reply.send({ ...placeholder, status: "queued" });
      generateOne(nb, undefined, convKey).then(async ({ text, thought, usage }) => {
        respStoreSet(respId, convKey, await resolveBuiltinCalls(nb, buildResponse(respId, text, nb, usage, "completed", thought)));
      }).catch((e) => {
        const failed = buildResponse(respId, "", nb, null, "failed");
        failed.output = [];
        failed.error = { code: "server_error", message: (e as Error).message };
        respStoreSet(respId, convKey, failed);
      });
      return;
    }

    const ctrl: import("../lib/acp.ts").CancelHandle = {};
    const state = { inFlight: true };
    armDisconnectCancel(req, ctrl, state);
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    try {
      if (body.stream) {
        const res = sseBegin(reply);
        const ev = (type: string, payload: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);

        ev("response.created", { response: { ...buildResponse(respId, "", nb, null, "in_progress"), output: [] } });
        ev("response.in_progress", { response: { id: respId, status: "in_progress" } });

        // Items are opened lazily in arrival order: reasoning chunks become a
        // `reasoning` output item, text chunks a `message` item.
        interface StreamItem {
          id: string;
          idx: number;
          text?: string;
          closed?: boolean;
          part?: { type: string; text: string; annotations: unknown[] };
        }
        let outIdx = 0, reasoning: StreamItem | null = null, msg: StreamItem | null = null;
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
        const wantsClientTools = nb.tools?.length && nb.tool_choice !== "none";
        const guard = wantsClientTools ? createStreamGuard() : null;
        const emitText = (t: string) => {
          closeReasoning();
          const m = ensureMessage();
          if (m.part) m.part.text += t;
          ev("response.output_text.delta", { item_id: m.id, output_index: m.idx, content_index: 0, delta: t });
        };
        const { text, thought, usage } = await generateOne(nb, (kind, t) => {
          if (kind === "thought") {
            const r = ensureReasoning();
            r.text = (r.text ?? "") + t;
            ev("response.reasoning_summary_text.delta", { item_id: r.id, output_index: r.idx, summary_index: 0, delta: t });
          } else if (guard) {
            for (const piece of guard.push(t)) emitText(piece);
          } else {
            emitText(t);
          }
        }, convKey, ctrl);
        if (guard) for (const piece of guard.finish()) emitText(piece);
        state.inFlight = false;
        clearInterval(heartbeat);
        closeReasoning();

        const final = await resolveBuiltinCalls(nb, buildResponse(respId, text, nb, usage, "completed", thought));
        // The done events carry the authoritative final text — when the
        // response ends in a message that's the post-hoc-truncated output
        // (streams are untruncated); otherwise it's whatever streamed.
        const lastIsMessage = final.output[final.output.length - 1]?.type === "message";
        const closeMessage = () => {
          if (!msg) return;
          const m = msg;
          const finalText = lastIsMessage ? final.output_text : m.part?.text ?? "";
          ev("response.output_text.done", { item_id: m.id, output_index: m.idx, content_index: 0, text: finalText });
          ev("response.content_part.done", { item_id: m.id, output_index: m.idx, content_index: 0, part: { ...m.part, text: finalText } });
          ev("response.output_item.done", { output_index: m.idx, item: { id: m.id, type: "message", status: "completed", role: "assistant", content: [{ ...m.part, text: finalText }] } });
        };
        // Every non-message item the stream hasn't opened yet (parallel
        // function calls, image results) closes now in output order.
        const streamedTypes = new Set(["reasoning", "message"]);
        const pendingItems = final.output.filter((it: Rec) => !streamedTypes.has(it.type));
        closeMessage();
        if (!msg && !pendingItems.length && final.output.length) {
          // No text chunks arrived (e.g. empty response) — emit the final message item.
          const m = final.output[final.output.length - 1];
          ev("response.output_item.added", { output_index: outIdx, item: { ...m, status: "in_progress" } });
          ev("response.output_item.done", { output_index: outIdx, item: m });
        }
        for (const item of pendingItems) {
          const idx = final.output.indexOf(item);
          ev("response.output_item.added", { output_index: idx, item: { ...item, status: "in_progress" } });
          if (item.type === "function_call") {
            ev("response.function_call_arguments.done", { item_id: item.id, output_index: idx, arguments: item.arguments });
          }
          ev("response.output_item.done", { output_index: idx, item });
        }
        ev("response.completed", { response: final });
        respStoreSet(respId, convKey, final);
        res.end();
        return;
      }

      const done = cfFlush(reply.raw);
      const { text, thought, usage } = await generateOne(nb, undefined, convKey, ctrl);
      const final = await resolveBuiltinCalls(nb, buildResponse(respId, text, nb, usage, "completed", thought));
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
        return reply.raw.end(JSON.stringify({ error: { message: (e as Error).message, type: "upstream_error", param: null, code: null } }));
      }
      return openaiError(reply, 502, (e as Error).message, "upstream_error");
    }
  });

  // Response retrieval + deletion (background/polling support).
  app.get("/v1/responses/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const e = respStore.get((req.params as Rec).id);
    return e ? reply.send(e.response) : openaiError(reply, 404, "response not found");
  });
  app.delete("/v1/responses/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    if (!respStore.delete((req.params as Rec).id)) return openaiError(reply, 404, "response not found");
    return reply.send({ id: (req.params as Rec).id, object: "response", deleted: true });
  });
}
