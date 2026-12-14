// lib/blocks.js — OpenAI content parts -> ACP prompt content blocks.
// `image_url` parts become {type:"image", data, mimeType} (data: URLs decode
// directly; http(s) URLs are fetched shim-side, 15s/20MB caps). `file` parts
// with text/* data decode inline as text. Anything else is dropped.
//
// NOTE: unlike lib/convert.ts this module is effectful — remote image fetch
// is network I/O. Everything else in it is deterministic conversion.

import type { Message } from "./types.ts";

/** ACP prompt content block (text or base64 image). */
export interface ContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

/**
 * Resolve an image_url to base64 + mimeType. data: URLs decode inline;
 * http(s) URLs fetch with a 15s timeout and a 20MB cap.
 */
export async function resolveImageUrl(url: string): Promise<{ data: string; mimeType: string }> {
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(url);
  if (m) return { data: m[2], mimeType: m[1] };
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`image fetch failed: HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 20 * 1024 * 1024) throw new Error("image exceeds 20MB");
  return { data: buf.toString("base64"), mimeType: (r.headers.get("content-type") ?? "image/png").split(";")[0] };
}

/**
 * One OpenAI message -> ACP content blocks. Role prefixes mirror the
 * flattenMessages transcript format so primed and flattened history read
 * identically to the model. Tool calls/results carry their ids for pairing.
 */
export async function messageToBlocks(m: Message): Promise<ContentBlock[]> {
  const prefix = ({ system: "SYSTEM", user: "USER", assistant: "ASSISTANT", tool: "TOOL" } as Record<string, string>)[m.role] ?? m.role.toUpperCase();
  const calls = m.role === "assistant" && m.tool_calls?.length
    ? ` [tool_calls: ${m.tool_calls.map((t) => `${t.function?.name ?? "unknown"}(${t.function?.arguments ?? "{}"})${t.id ? ` id=${t.id}` : ""}`).join(", ")}]`
    : "";
  if (typeof m.content === "string" || m.content == null) {
    const head = m.role === "tool" && m.tool_call_id ? `TOOL RESULT ${m.tool_call_id}:` : `${prefix}:`;
    return [{ type: "text", text: `${head} ${m.content ?? ""}${calls}` }];
  }
  const blocks: ContentBlock[] = [];
  let first = true;
  const head = () => (first ? `${prefix}: ` : "");
  for (const p of m.content) {
    if (p.type === "text" && p.text) {
      blocks.push({ type: "text", text: `${head()}${p.text}${calls}` });
      first = false;
    } else if (p.type === "image_url" && p.image_url?.url) {
      const img = await resolveImageUrl(p.image_url.url);
      if (first) { blocks.push({ type: "text", text: `${prefix}:${calls}` }); first = false; }
      blocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
    } else if (p.type === "file" && p.file?.file_data) {
      const dm = /^data:([^;,]+);base64,(.+)$/s.exec(p.file.file_data);
      const txt = dm ? Buffer.from(dm[2], "base64").toString("utf8") : null;
      if (txt) {
        blocks.push({ type: "text", text: `${head()}[file ${p.file.filename ?? "attachment"}]:\n${txt}` });
        first = false;
      }
    }
  }
  if (!blocks.length) blocks.push({ type: "text", text: `${prefix}:${calls}` });
  return blocks;
}

export async function messagesToBlocks(messages: Message[]): Promise<ContentBlock[]> {
  const out: ContentBlock[] = [];
  for (const m of messages) out.push(...await messageToBlocks(m));
  return out;
}
