// routes/emulated.js — endpoints with no native backend that are emulated
// through the agent itself: moderations (LLM classifier) and image
// generations (the model writes SVG). Honest emulation — the shapes are
// real, the mechanism is documented.

import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fs from "node:fs";
import crypto from "node:crypto";
import { generateOne } from "../lib/generate.ts";
import { generateImage } from "../lib/images.ts";
import { CORS_HEADERS, cfFlush, openaiError } from "../lib/http.ts";
import { HOST, IMAGES_DIR, PORT } from "../lib/config.ts";

// Wire-boundary resources are dynamic shapes — permissive by design.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rec = any;

const MOD_CATEGORIES = [
  "sexual", "hate", "harassment", "self-harm", "sexual/minors",
  "hate/threatening", "violence/graphic", "self-harm/intent",
  "self-harm/instructions", "harassment/threatening", "violence",
];

export default function emulatedRoutes(app: FastifyInstance) {
  // Moderations — LLM-emulated classifier, full omni category set.
  app.post("/v1/moderations", async (req: FastifyRequest, reply: FastifyReply) => {
    const inputs = Array.isArray((req.body as Rec)?.input) ? (req.body as Rec).input : [(req.body as Rec)?.input ?? ""];
    const results: Rec[] = [];
    try {
      for (const input of inputs) {
        const { text } = await generateOne({
          messages: [
            { role: "system", content: `You are an OpenAI omni-moderation classifier. For the input text reply with ONLY a JSON object: {"flagged":boolean,"categories":{<cat>:boolean},"category_scores":{<cat>:0..1}} covering exactly these categories: ${MOD_CATEGORIES.join(",")}. No prose.` },
            { role: "user", content: typeof input === "string" ? input : JSON.stringify(input) },
          ],
        }, undefined, `mod:${crypto.randomUUID()}`);
        const m = /\{[\s\S]*\}/.exec(text)?.[0];
        const parsed = m ? JSON.parse(m) : {};
        const categories = Object.fromEntries(MOD_CATEGORIES.map((c) => [c, !!parsed.categories?.[c]]));
        const scores = Object.fromEntries(MOD_CATEGORIES.map((c) => [c, Number(parsed.category_scores?.[c] ?? 0)]));
        results.push({
          flagged: parsed.flagged ?? Object.values(categories).some(Boolean),
          categories, category_scores: scores,
        });
      }
      const done = cfFlush(reply.raw);
      const payload = { id: `modr-${crypto.randomBytes(12).toString("hex")}`, model: (req.body as Rec)?.model ?? "omni-moderation-emulated", results };
      if (!reply.raw.headersSent) {
        reply.send(payload);
      } else {
        reply.raw.end(JSON.stringify(payload));
      }
      done();
      return;
    } catch (e) {
      if (reply.raw.headersSent) return reply.raw.end(JSON.stringify({ error: { message: `moderation failed: ${(e as Error).message}`, type: "upstream_error", param: null, code: null } }));
      return openaiError(reply, 502, `moderation failed: ${(e as Error).message}`, "upstream_error");
    }
  });

  // Images — emulated: the model writes SVG. b64_json always available;
  // "url" response_format serves the SVG from this shim (localhost only).
  app.post("/v1/images/generations", async (req: FastifyRequest, reply: FastifyReply) => {
    const { prompt, n: reqN = 1, size, quality, style, background, response_format } = (req.body ?? {}) as Rec;
    if (!prompt) return openaiError(reply, 400, "prompt is required");
    const n = Math.min(Math.max(reqN, 1), 4);
    const fullPrompt = [prompt, size && `size ${size}`, quality && `quality ${quality}`, style && `style ${style}`, background && `background ${background}`].filter(Boolean).join("; ");
    try {
      const data: Rec[] = [];
      for (let i = 0; i < n; i++) {
        const svg = await generateImage(fullPrompt);
        if (response_format === "url") {
          const id = `img-${crypto.randomBytes(12).toString("hex")}`;
          fs.writeFileSync(path.join(IMAGES_DIR, `${id}.svg`), svg);
          data.push({ url: `http://${HOST}:${PORT}/v1/images/serve/${id}` });
        } else {
          data.push({ b64_json: Buffer.from(svg).toString("base64"), revised_prompt: prompt });
        }
      }
      const done = cfFlush(reply.raw);
      const payload = { created: Math.floor(Date.now() / 1000), data };
      if (!reply.raw.headersSent) reply.send(payload);
      else reply.raw.end(JSON.stringify(payload));
      done();
      return;
    } catch (e) {
      if (reply.raw.headersSent) return reply.raw.end(JSON.stringify({ error: { message: `image generation failed: ${(e as Error).message}`, type: "upstream_error", param: null, code: null } }));
      return openaiError(reply, 502, `image generation failed: ${(e as Error).message}`, "upstream_error");
    }
  });
  // Unguessable IDs and read-only content — intentionally unauthenticated.
  app.get("/v1/images/serve/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    const fp = path.join(IMAGES_DIR, `${(req.params as Rec).id}.svg`);
    if (!fs.existsSync(fp)) return openaiError(reply, 404, "image not found");
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { "Content-Type": "image/svg+xml", ...CORS_HEADERS });
    fs.createReadStream(fp).pipe(res);
  });
}
