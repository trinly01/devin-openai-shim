// routes/files.js — Files (real local-disk storage under .data/files/) and
// Batches (real async JSONL processing through the generation layer). They
// share the files index, so they share a module.

import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { runChatCompletion, generateOne } from "../lib/generate.js";
import { buildResponse, normalizeResponsesRequest, respStoreSet, rid } from "../lib/responses.js";
import { CORS_HEADERS, openaiError } from "../lib/http.js";
import { DATA_DIR, FILES_DIR } from "../lib/config.js";

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

const filesIndex = new Map(); // id -> meta
const filesIndexPath = path.join(DATA_DIR, "files.json");
try {
  for (const m of JSON.parse(fs.readFileSync(filesIndexPath, "utf8"))) filesIndex.set(m.id, m);
} catch { /* fresh store */ }
const saveFilesIndex = () =>
  fs.writeFileSync(filesIndexPath, JSON.stringify([...filesIndex.values()], null, 0));

function fileObject(m) {
  return { id: m.id, object: "file", bytes: m.bytes, created_at: m.created_at, filename: m.filename, purpose: m.purpose };
}

async function storeFile(data, filename, purpose) {
  const id = `file-${crypto.randomBytes(12).toString("hex")}`;
  fs.writeFileSync(path.join(FILES_DIR, id), data);
  const meta = { id, bytes: data.length, created_at: Math.floor(Date.now() / 1000), filename: filename ?? id, purpose: purpose ?? "user_data" };
  filesIndex.set(id, meta);
  saveFilesIndex();
  return meta;
}

// Minimal multipart/form-data parser (enough for OpenAI file uploads).
function parseMultipartBuffer(buf, contentType) {
  const boundary = (contentType ?? "").split("boundary=")[1];
  if (!boundary) throw new Error("multipart: missing boundary");
  const sep = Buffer.from(`--${boundary}`);
  const parts = {};
  let pos = buf.indexOf(sep);
  while (pos >= 0) {
    pos += sep.length;
    if (buf[pos] === 0x2d) break; // trailing --
    if (buf[pos] === 0x0d) pos += 2; // CRLF
    const next = buf.indexOf(sep, pos);
    const seg = buf.slice(pos, next < 0 ? buf.length : next);
    const hdrEnd = seg.indexOf("\r\n\r\n");
    const hdr = seg.slice(0, hdrEnd).toString("latin1");
    let data = seg.slice(hdrEnd + 4);
    if (data.length >= 2 && data[data.length - 2] === 0x0d) data = data.slice(0, -2);
    const name = /name="([^"]+)"/.exec(hdr)?.[1];
    const filename = /filename="([^"]*)"/.exec(hdr)?.[1];
    if (name) parts[name] = { filename, data };
    pos = next;
  }
  return parts;
}

// ---------------------------------------------------------------------------
// Batches — real async processing of JSONL files through our own endpoints.
// ---------------------------------------------------------------------------

const batches = new Map();

async function runBatchItem(item) {
  const url = item.url ?? "";
  try {
    if (url.includes("/v1/chat/completions")) {
      return { status_code: 200, request_id: `req_${crypto.randomBytes(8).toString("hex")}`, body: await runChatCompletion(item.body ?? {}) };
    }
    if (url.includes("/v1/responses")) {
      const { convKey, normBody, error } = normalizeResponsesRequest(item.body ?? {}, `batch:${crypto.randomUUID()}`);
      if (error) return { status_code: 400, body: { error: { message: error } } };
      const respId = rid("resp");
      const { text, usage } = await generateOne(normBody, undefined, convKey);
      const final = buildResponse(respId, text, normBody, usage);
      respStoreSet(respId, convKey, final);
      return { status_code: 200, request_id: `req_${crypto.randomBytes(8).toString("hex")}`, body: final };
    }
    return { status_code: 404, body: { error: { message: `endpoint '${url}' not supported in batches`, type: "invalid_request_error" } } };
  } catch (e) {
    return { status_code: 502, body: { error: { message: e.message, type: "upstream_error" } } };
  }
}

async function processBatch(b) {
  b.status = "in_progress";
  b.in_progress_at = Math.floor(Date.now() / 1000);
  const inputPath = path.join(FILES_DIR, b.input_file_id);
  const outId = `file-${crypto.randomBytes(12).toString("hex")}`;
  const outLines = [];
  try {
    const lines = fs.readFileSync(inputPath, "utf8").split("\n").filter((l) => l.trim());
    b.request_counts.total = lines.length;
    for (const line of lines) {
      if (b.status === "cancelling" || b.status === "cancelled") break;
      let item = {};
      try { item = JSON.parse(line); } catch { /* malformed → error row below */ }
      const response = item.method === "POST" || !item.method ? await runBatchItem(item) : { status_code: 400, body: { error: { message: "only POST batch items are supported" } } };
      outLines.push(JSON.stringify({ id: `batch_req_${crypto.randomBytes(8).toString("hex")}`, custom_id: item.custom_id ?? null, response, error: null }));
      if (response.status_code < 300) b.request_counts.completed++; else b.request_counts.failed++;
    }
    const outBuf = Buffer.from(outLines.join("\n") + "\n");
    fs.writeFileSync(path.join(FILES_DIR, outId), outBuf);
    filesIndex.set(outId, { id: outId, bytes: outBuf.length, created_at: Math.floor(Date.now() / 1000), filename: `${b.id}_output.jsonl`, purpose: "batch_output" });
    saveFilesIndex();
    b.output_file_id = outId;
    b.status = b.status === "cancelling" ? "cancelled" : "completed";
  } catch (e) {
    b.status = "failed";
    b.errors = { object: "list", data: [{ code: "processing_error", message: e.message }] };
  }
  b[b.status === "completed" ? "completed_at" : b.status === "cancelled" ? "cancelled_at" : "failed_at"] = Math.floor(Date.now() / 1000);
}

export default function filesRoutes(app) {
  app.post("/v1/files", async (req, reply) => {
    try {
      if ((req.headers["content-type"] ?? "").includes("multipart/form-data")) {
        const parts = parseMultipartBuffer(req.body, req.headers["content-type"]);
        if (!parts.file?.data?.length) return openaiError(reply, 400, "multipart 'file' part is required");
        const meta = await storeFile(parts.file.data, parts.file.filename, parts.purpose?.data?.toString());
        return reply.send(fileObject(meta));
      }
      // JSON fallback: {file_data: "<base64|data-url>", filename, purpose}
      const b = req.body ?? {};
      const dm = /^data:[^;,]+;base64,(.+)$/s.exec(b.file_data ?? "")?.[1] ?? b.file_data;
      if (!dm) return openaiError(reply, 400, "file_data (base64) required for JSON uploads");
      const meta = await storeFile(Buffer.from(dm, "base64"), b.filename, b.purpose);
      return reply.send(fileObject(meta));
    } catch (e) {
      return openaiError(reply, 400, `file upload failed: ${e.message}`);
    }
  });
  app.get("/v1/files", async (_req, reply) =>
    reply.send({ object: "list", data: [...filesIndex.values()].map(fileObject) }));
  app.get("/v1/files/:id", async (req, reply) =>
    filesIndex.has(req.params.id) ? reply.send(fileObject(filesIndex.get(req.params.id))) : openaiError(reply, 404, "file not found", "file_not_found"));
  app.get("/v1/files/:id/content", async (req, reply) => {
    const m = filesIndex.get(req.params.id);
    const fp = m && path.join(FILES_DIR, m.id);
    if (!fp || !fs.existsSync(fp)) return openaiError(reply, 404, "file content not found", "file_not_found");
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${m.filename}"`,
      ...CORS_HEADERS,
    });
    fs.createReadStream(fp).pipe(res);
  });
  app.delete("/v1/files/:id", async (req, reply) => {
    const m = filesIndex.get(req.params.id);
    if (!m) return openaiError(reply, 404, "file not found", "file_not_found");
    fs.rmSync(path.join(FILES_DIR, m.id), { force: true });
    filesIndex.delete(m.id);
    saveFilesIndex();
    return reply.send({ id: m.id, object: "file", deleted: true });
  });

  app.post("/v1/batches", async (req, reply) => {
    const { input_file_id, endpoint, completion_window } = req.body ?? {};
    const m = filesIndex.get(input_file_id);
    if (!m) return openaiError(reply, 400, `input_file_id '${input_file_id}' not found`);
    if (!["/v1/chat/completions", "/v1/responses"].includes(endpoint))
      return openaiError(reply, 400, `endpoint '${endpoint}' not supported (allowed: /v1/chat/completions, /v1/responses)`);
    const b = {
      id: `batch_${crypto.randomBytes(12).toString("hex")}`, object: "batch",
      input_file_id, endpoint, completion_window: completion_window ?? "24h",
      status: "validating", created_at: Math.floor(Date.now() / 1000),
      metadata: req.body.metadata ?? {},
      request_counts: { total: 0, completed: 0, failed: 0 },
    };
    batches.set(b.id, b);
    processBatch(b).catch(() => {});
    b.status = "validating"; // processBatch may have raced to completion on small inputs
    return reply.send({ ...b });
  });
  app.get("/v1/batches", async (req, reply) =>
    reply.send({ object: "list", data: [...batches.values()].slice(-Number(req.query.limit ?? 20)) }));
  app.get("/v1/batches/:id", async (req, reply) =>
    batches.has(req.params.id) ? reply.send(batches.get(req.params.id)) : openaiError(reply, 404, "batch not found", "batch_not_found"));
  app.post("/v1/batches/:id/cancel", async (req, reply) => {
    const b = batches.get(req.params.id);
    if (!b) return openaiError(reply, 404, "batch not found", "batch_not_found");
    if (["in_progress", "validating"].includes(b.status)) b.status = "cancelling";
    return reply.send(b);
  });
}
