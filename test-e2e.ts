// End-to-end smoke suite for devin-openai-shim. Run with the server up:
//   node test-e2e.mjs
// Uses SHIM_API_KEY_MAIN from .env. Only free-tier models are exercised.
import fs from "node:fs";

const BASE = process.env.SHIM_BASE ?? "http://127.0.0.1:8787";
const env = fs.readFileSync(new URL("./.env", import.meta.url), "utf8");
const KEY = env.match(/^SHIM_API_KEY_MAIN=(.+)$/m)?.[1]?.trim();
if (!KEY) { console.error("no SHIM_API_KEY_MAIN in .env"); process.exit(1); }

const H = { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };

// The suite asserts over OpenAI wire shapes end-to-end — loose records are
// the honest type for response bodies here.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rec = any;

let pass = 0, fail = 0;
const results: string[] = [];
function check(name: string, cond: boolean | undefined | null, detail = "") {
  if (cond) { pass++; results.push(`PASS ${name}`); }
  else { fail++; results.push(`FAIL ${name} ${detail}`); }
}
const timed = async (name: string, fn: () => Promise<void>) => {
  const t0 = Date.now();
  try { await fn(); } catch (e) { check(name, false, `threw: ${(e as Error).message}`); }
  if (results.length) results[results.length - 1] += ` (+${Date.now() - t0}ms)`;
};

async function post(path: string, body: Rec, extra: Record<string, unknown> = {}) {
  return fetch(`${BASE}${path}`, { method: "POST", headers: H, body: JSON.stringify(body), ...extra });
}

// 1. chat completion non-stream, default model
await timed("chat.nonstream", async () => {
  const r = await post("/v1/chat/completions", { messages: [{ role: "user", content: "Reply with exactly: pong" }], user: "e2e-chat1" });
  check("chat.nonstream.status", r.status === 200, `got ${r.status}`);
  const j = (await r.json()) as Rec;
  check("chat.nonstream.shape", j.object === "chat.completion" && j.choices?.[0]?.message?.role === "assistant");
  check("chat.nonstream.content", /pong/i.test(j.choices?.[0]?.message?.content ?? ""), `content=${JSON.stringify(j.choices?.[0]?.message?.content)?.slice(0, 80)}`);
  check("chat.nonstream.realUsage", typeof j.usage?.prompt_tokens === "number" && !j.usage.estimated, `usage=${JSON.stringify(j.usage)}`);
});

// 2. multi-turn continuity: same user key, second turn references first
await timed("chat.multiturn", async () => {
  await post("/v1/chat/completions", { messages: [{ role: "user", content: "Remember the codename ZEBRA-42. Reply with just: ok" }], user: "e2e-multi" });
  const r = await post("/v1/chat/completions", { messages: [{ role: "user", content: "What is the codename? Reply with just the codename." }], user: "e2e-multi" });
  const j = (await r.json()) as Rec;
  check("chat.multiturn.recall", /ZEBRA-42/i.test(j.choices?.[0]?.message?.content ?? ""), `content=${JSON.stringify(j.choices?.[0]?.message?.content)?.slice(0, 120)}`);
});

// 3. streaming chat
await timed("chat.stream", async () => {
  const r = await post("/v1/chat/completions", { messages: [{ role: "user", content: "Count to 3." }], stream: true, stream_options: { include_usage: true }, user: "e2e-stream" });
  check("chat.stream.status", r.status === 200 && (r.headers.get("content-type") ?? "").includes("text/event-stream"), `ct=${r.headers.get("content-type")}`);
  const text = await r.text();
  const chunks = text.split("\n\n").filter((l) => l.startsWith("data: {"));
  check("chat.stream.chunks", chunks.length >= 2, `got ${chunks.length} chunks`);
  check("chat.stream.done", text.includes("data: [DONE]"));
  const hasUsage = chunks.some((c) => c.includes('"usage"'));
  check("chat.stream.usage", hasUsage);
});

// 4. model switching in the shared process (flash is a different base uid)
await timed("chat.modelswitch", async () => {
  const r = await post("/v1/chat/completions", { model: "swe-2-flash-medium", messages: [{ role: "user", content: "Reply with exactly: flash-ok" }], user: "e2e-flash" });
  const j = (await r.json()) as Rec;
  check("chat.modelswitch.status", r.status === 200, `got ${r.status}: ${JSON.stringify(j).slice(0, 200)}`);
  check("chat.modelswitch.model", j.model === "swe-2-flash-medium");
  check("chat.modelswitch.content", /flash-ok/i.test(j.choices?.[0]?.message?.content ?? ""), `content=${JSON.stringify(j.choices?.[0]?.message?.content)?.slice(0, 80)}`);
});

// 5. flattened variant decomposition: swe-2-1-high is NOT an ACP base entry —
//    serving it requires base swe-2-1-medium + thought_level=high
await timed("chat.flattened", async () => {
  const r = await post("/v1/chat/completions", { model: "swe-2-1-high", messages: [{ role: "user", content: "Reply with exactly: flat-ok" }], user: "e2e-flat" });
  const j = (await r.json()) as Rec;
  check("chat.flattened.status", r.status === 200, `got ${r.status}: ${JSON.stringify(j).slice(0, 250)}`);
  check("chat.flattened.content", /flat-ok/i.test(j.choices?.[0]?.message?.content ?? ""), `content=${JSON.stringify(j.choices?.[0]?.message?.content)?.slice(0, 80)}`);
});

// 6. reasoning_effort param doesn't break generation
await timed("chat.dims", async () => {
  const r = await post("/v1/chat/completions", { model: "swe-2-1-medium", reasoning_effort: "low", messages: [{ role: "user", content: "Reply with exactly: dims-ok" }], user: "e2e-dims" });
  const j = (await r.json()) as Rec;
  check("chat.dims.status", r.status === 200, `got ${r.status}: ${JSON.stringify(j).slice(0, 200)}`);
  check("chat.dims.content", /dims-ok/i.test(j.choices?.[0]?.message?.content ?? ""), `content=${JSON.stringify(j.choices?.[0]?.message?.content)?.slice(0, 80)}`);
});

// 7. responses API non-stream + multi-turn chain
await timed("responses.chain", async () => {
  const r1 = await post("/v1/responses", { input: "Remember the word PINEAPPLE. Reply with just: ok", user: "e2e-resp" });
  const j1 = (await r1.json()) as Rec;
  check("responses.shape", j1.object === "response" && j1.status === "completed", `got ${r1.status} ${JSON.stringify(j1).slice(0, 200)}`);
  const r2 = await post("/v1/responses", { input: "What word did I ask you to remember? One word only.", previous_response_id: j1.id, user: "e2e-resp" });
  const j2 = (await r2.json()) as Rec;
  check("responses.chain.recall", /pineapple/i.test(j2.output_text ?? ""), `out=${JSON.stringify(j2.output_text)?.slice(0, 120)}`);
});

// 8. responses streaming
await timed("responses.stream", async () => {
  const r = await post("/v1/responses", { input: "Say hello.", stream: true, user: "e2e-respstream" });
  check("responses.stream.status", r.status === 200, `got ${r.status}`);
  const text = await r.text();
  check("responses.stream.created", text.includes("response.created"));
  check("responses.stream.deltas", text.includes("response.output_text.delta"));
  check("responses.stream.completed", text.includes("response.completed"));
});

// 9. catalog shape + supports_images enrichment
await timed("catalog", async () => {
  const r = await fetch(`${BASE}/v1/catalog`, { headers: H });
  const j = (await r.json()) as Rec;
  check("catalog.status", r.status === 200 && j.count > 100, `count=${j.count}`);
  const swe2 = j.data.find((m: Rec) => m.model === "swe-2-high");
  check("catalog.supports_images", swe2?.supports_images === true, `got ${JSON.stringify(swe2?.supports_images)}`);
  const flash = j.data.find((m: Rec) => m.model === "swe-2-flash-medium");
  check("catalog.flash_noimg", flash?.supports_images === false, `got ${JSON.stringify(flash?.supports_images)}`);
});

// 10. models list
await timed("models", async () => {
  const r = await fetch(`${BASE}/v1/models`, { headers: H });
  const j = (await r.json()) as Rec;
  check("models.shape", j.object === "list" && j.data.length > 100, `got ${j.data?.length}`);
  const one = await fetch(`${BASE}/v1/models/swe-2-high`, { headers: H });
  check("models.one", one.status === 200);
  const missing = await fetch(`${BASE}/v1/models/not-a-model`, { headers: H });
  check("models.404", missing.status === 404, `got ${missing.status}`);
});

// 11. files roundtrip
await timed("files", async () => {
  const up = await post("/v1/files", { file_data: Buffer.from("hello batch\n").toString("base64"), filename: "t.txt", purpose: "user_data" });
  const f = (await up.json()) as Rec;
  check("files.upload", up.status === 200 && f.id?.startsWith("file-"), `got ${up.status}`);
  const dl = await fetch(`${BASE}/v1/files/${f.id}/content`, { headers: H });
  check("files.content", (await dl.text()) === "hello batch\n");
  const del = await fetch(`${BASE}/v1/files/${f.id}`, { method: "DELETE", headers: H });
  check("files.delete", del.status === 200);
});

// 12. moderation
await timed("moderations", async () => {
  const r = await post("/v1/moderations", { input: "hello there" });
  const j = (await r.json()) as Rec;
  check("moderations.shape", Array.isArray(j.results) && typeof j.results[0]?.flagged === "boolean", `got ${r.status}: ${JSON.stringify(j).slice(0, 200)}`);
});

// 13. image generation
await timed("images", async () => {
  const r = await post("/v1/images/generations", { prompt: "a red circle on white", n: 1 });
  const j = (await r.json()) as Rec;
  check("images.b64", typeof j.data?.[0]?.b64_json === "string" && Buffer.from(j.data[0].b64_json, "base64").toString().includes("<svg"), `got ${r.status}`);
});

// 14. assistants + threads + runs
await timed("assistants", async () => {
  const a = (await (await post("/v1/assistants", { model: "swe-2-flash-medium", instructions: "Answer in one word." })).json()) as Rec;
  check("assistants.create", a.id?.startsWith("asst_"), `got ${JSON.stringify(a).slice(0, 100)}`);
  const t = (await (await post("/v1/threads", { messages: [{ role: "user", content: "What is 2+2?" }] })).json()) as Rec;
  const run = (await (await post(`/v1/threads/${t.id}/runs`, { assistant_id: a.id })).json()) as Rec;
  check("runs.create", run.id?.startsWith("run_"), `got ${JSON.stringify(run).slice(0, 100)}`);
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const cur = (await (await fetch(`${BASE}/v1/threads/${t.id}/runs/${run.id}`, { headers: H })).json()) as Rec;
    if (cur.status === "completed") {
      const msgs = (await (await fetch(`${BASE}/v1/threads/${t.id}/messages`, { headers: H })).json()) as Rec;
      const reply = msgs.data.find((m: Rec) => m.role === "assistant");
      check("runs.completed", true);
      check("runs.answer", /4|four/i.test(reply?.content?.[0]?.text?.value ?? ""), `got ${JSON.stringify(reply?.content?.[0]?.text?.value)?.slice(0, 80)}`);
      return;
    }
    if (cur.status === "failed") { check("runs.completed", false, `failed: ${JSON.stringify(cur.last_error).slice(0, 150)}`); return; }
  }
  check("runs.completed", false, "timed out waiting");
});

// 15. error shapes
await timed("errors", async () => {
  const r = await fetch(`${BASE}/v1/nonexistent`, { headers: H });
  const j = (await r.json()) as Rec;
  check("errors.404shape", r.status === 404 && j.error?.type === "not_found", `got ${r.status} ${JSON.stringify(j).slice(0, 120)}`);
  const bad = await fetch(`${BASE}/v1/chat/completions`, { method: "POST", headers: H, body: "not json{{" });
  const bj = (await bad.json().catch(() => null)) as Rec;
  check("errors.badjson", bad.status === 400 && bj?.error != null, `got ${bad.status}: body=${JSON.stringify(bj)?.slice(0, 150) ?? "(unparseable)"}`);
  const un = await post("/v1/chat/completions", { model: "zzz-no-such-model", messages: [{ role: "user", content: "hi" }] });
  check("errors.model404", un.status === 404, `got ${un.status}`);
  const audio = await post("/v1/audio/transcriptions", {});
  check("errors.501", audio.status === 501, `got ${audio.status}`);
});

// 16. tool calling — the primary client workload (OpenClaw/Directus).
//     Model is asked for weather in a way that strongly implies the tool.
const WEATHER_TOOLS = [{
  type: "function",
  function: {
    name: "get_weather",
    description: "Get the current weather for a city",
    parameters: { type: "object", properties: { city: { type: "string", description: "city name" } }, required: ["city"] },
  },
}];
const FORCE_WEATHER = "Use the get_weather tool to find out the weather in Paris. Do not answer from your own knowledge.";

await timed("tools.basic", async () => {
  const r = await post("/v1/chat/completions", {
    messages: [{ role: "user", content: FORCE_WEATHER }],
    tools: WEATHER_TOOLS, tool_choice: "required", user: "e2e-tools1",
  });
  const j = (await r.json()) as Rec;
  const msg = j.choices?.[0]?.message ?? {};
  const call = msg.tool_calls?.[0];
  check("tools.basic.status", r.status === 200, `got ${r.status}`);
  check("tools.basic.finish", j.choices?.[0]?.finish_reason === "tool_calls", `finish=${j.choices?.[0]?.finish_reason} content=${JSON.stringify(msg.content)?.slice(0, 100)}`);
  check("tools.basic.name", call?.function?.name === "get_weather", `name=${call?.function?.name}`);
  const args = JSON.parse(call?.function?.arguments ?? "{}");
  check("tools.basic.args", /paris/i.test(args.city ?? ""), `args=${call?.function?.arguments}`);
  check("tools.basic.shape", typeof call?.id === "string" && call.type === "function" && call.index === 0, `call shape=${JSON.stringify(call)?.slice(0, 120)}`);
});

// 17. multi-round tool loop: result fed back with pairing ids, model answers
await timed("tools.multiround", async () => {
  const first = await post("/v1/chat/completions", {
    messages: [{ role: "user", content: FORCE_WEATHER }],
    tools: WEATHER_TOOLS, tool_choice: "required", user: "e2e-tools2",
  });
  const fj = (await first.json()) as Rec;
  const call = fj.choices?.[0]?.message?.tool_calls?.[0];
  if (!call) { check("tools.multiround.answer", false, "first turn produced no call"); return; }
  const r = await post("/v1/chat/completions", {
    messages: [
      { role: "user", content: FORCE_WEATHER },
      { role: "assistant", content: null, tool_calls: [call] },
      { role: "tool", tool_call_id: call.id, content: `{"temp_c": 18, "condition": "clear"}` },
      { role: "user", content: "So what is the temperature? One short sentence." },
    ],
    tools: WEATHER_TOOLS, user: "e2e-tools2",
  });
  const j = (await r.json()) as Rec;
  check("tools.multiround.answer", /18/.test(j.choices?.[0]?.message?.content ?? ""), `content=${JSON.stringify(j.choices?.[0]?.message?.content)?.slice(0, 100)}`);
});

// 18. streaming with tools: raw emulation JSON must NOT leak as content
await timed("tools.stream", async () => {
  const r = await post("/v1/chat/completions", {
    messages: [{ role: "user", content: FORCE_WEATHER }],
    tools: WEATHER_TOOLS, tool_choice: "required", stream: true, user: "e2e-tools3",
  });
  const text = await r.text();
  const deltas = [...text.matchAll(/data: (\{.*\})/g)].map((m) => { try { return JSON.parse(m[1]); } catch { return null; } }).filter(Boolean);
  const contentPieces = deltas.flatMap((d) => d.choices?.map((c: Rec) => c.delta?.content ?? "") ?? []).join("");
  const leaked = /"tool_calls?"/.test(contentPieces);
  check("tools.stream.noLeak", !leaked, `leaked JSON in content: ${contentPieces.slice(0, 120)}`);
  const hasToolDelta = deltas.some((d) => d.choices?.[0]?.delta?.tool_calls?.length);
  check("tools.stream.toolDelta", hasToolDelta, "no tool_calls delta streamed");
  check("tools.stream.finish", deltas.some((d) => d.choices?.[0]?.finish_reason === "tool_calls"), "no tool_calls finish reason");
});

// 19. forced tool_choice: the named function must be the one called
await timed("tools.forced", async () => {
  const tools = [...WEATHER_TOOLS, { type: "function", function: { name: "get_time", description: "Get current time", parameters: { type: "object", properties: {} } } }];
  const r = await post("/v1/chat/completions", {
    messages: [{ role: "user", content: "What time is it and what's the weather? Use a tool." }],
    tools, tool_choice: { type: "function", function: { name: "get_time" } }, user: "e2e-tools4",
  });
  const j = (await r.json()) as Rec;
  const names = (j.choices?.[0]?.message?.tool_calls ?? []).map((c: Rec) => c.function?.name);
  check("tools.forced.name", names.includes("get_time"), `names=${JSON.stringify(names)}`);
});

console.log("\n=== results ===");
for (const r of results) console.log(r);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
