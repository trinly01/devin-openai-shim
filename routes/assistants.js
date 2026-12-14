// routes/assistants.js — Assistants v2 shape: assistants, threads, messages,
// runs, plus the trivial conversations store. In-memory stores; runs execute
// through the generation layer keyed by thread id (persistent ACP session →
// real multi-turn). runs/:id/steps is honestly empty — the shim doesn't
// decompose turns into steps.

import crypto from "node:crypto";
import { generateOne } from "../lib/generate.js";
import { applyPostHoc } from "../lib/convert.js";
import { openaiError } from "../lib/http.js";
import { DEVIN_MODEL } from "../lib/config.js";

const assistants = new Map();
const threads = new Map();
const runs = new Map();
const convs = new Map();

const asstObject = (a) => ({
  id: a.id, object: "assistant", created_at: a.created_at, name: a.name ?? null,
  description: a.description ?? null, model: a.model ?? DEVIN_MODEL,
  instructions: a.instructions ?? null, tools: a.tools ?? [],
  tool_resources: a.tool_resources ?? {}, metadata: a.metadata ?? {},
  temperature: a.temperature ?? null, top_p: a.top_p ?? null, response_format: a.response_format ?? "auto",
});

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
const convObject = (c) => ({ id: c.id, object: "conversation", created_at: c.created_at, metadata: c.metadata });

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

export default function assistantsRoutes(app) {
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

  // Conversations — trivial store backing the Responses `conversation` param.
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
}
