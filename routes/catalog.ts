// routes/catalog.js — model metadata endpoints: /v1/models, /v1/catalog
// (public), /v1/access, /health. Read-only; the only route family besides
// images/serve that's reachable without a key — and /v1/catalog still gates
// paid tiers behind one.

import { getCatalog, resolveModel } from "../lib/catalog.ts";
import { AGENT_TYPES } from "../lib/agenttypes.ts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { decomposeModelUid } from "../lib/models.ts";
import { sharedClient } from "../lib/acp.ts";
import { sessions } from "../lib/sessions.ts";
import { printQueueStats } from "../lib/print.ts";
import { openaiError } from "../lib/http.ts";
import { API_KEYS, DEVIN_MODEL, TRANSPORT } from "../lib/config.ts";

// Wire-boundary resources are dynamic shapes — permissive by design.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rec = any;

const MODEL = { id: DEVIN_MODEL, object: "model", created: 0, owned_by: "cognition" };

interface CatalogRouteDeps {
  keyLabel: (req: FastifyRequest) => string | null;
  accessLog: Map<string, unknown>;
}

export default function catalogRoutes(app: FastifyInstance, { keyLabel, accessLog }: CatalogRouteDeps) {
  // Every catalog model is servable — base models share one acp process via
  // per-session config; exotic flattened variants get a dedicated process.
  // Falls back to just DEVIN_MODEL when the catalog is unreachable.
  app.get("/v1/models", async (_req: FastifyRequest, reply: FastifyReply) => {
    try {
      const { data } = await getCatalog();
      const models: Rec[] = [];
      for (const fam of data.families ?? [])
        for (const v of fam.variants ?? [])
          models.push({ id: v.model_uid, object: "model", created: 0, owned_by: "cognition" });
      // Virtual agent models are always listed — specialist harnesses are
      // exactly what model pickers in orchestration clients need to see.
      for (const a of AGENT_TYPES) models.push({ id: a.model, object: "model", created: 0, owned_by: "cognition" });
      return reply.send({ object: "list", data: models.length ? models : [MODEL] });
    } catch {
      return reply.send({ object: "list", data: [MODEL, ...AGENT_TYPES.map((a) => ({ id: a.model, object: "model", created: 0, owned_by: "cognition" }))] });
    }
  });
  app.get("/v1/models/:id", async (req: FastifyRequest, reply: FastifyReply) => {
    if ((req.params as Rec).id === DEVIN_MODEL) return reply.send(MODEL);
    const mv = await resolveModel((req.params as Rec).id);
    return mv.error
      ? openaiError(reply, 404, "model not found")
      : reply.send({ id: mv.model, object: "model", created: 0, owned_by: "cognition" });
  });

  // Public model catalog: `devin models list --format json`, cached 5 min,
  // enriched with per-model image support captured from the ACP layer.
  app.get("/v1/catalog", async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const { data, stale } = await getCatalog();
      // Free models are public metadata; anything that bills credits requires
      // a shim API key. No key configured at all → open shim → everything is
      // visible to everyone.
      const authed = !API_KEYS.size || keyLabel(req) != null;
      const filter = String((req.query as Rec).filter ?? "all").toLowerCase(); // all|free|paid|recommended
      if (!authed && filter === "paid")
        return openaiError(reply, 401, "paid model listing requires Authorization: Bearer <key>", "invalid_request_error");
      const tier = ((req.query as Rec).tier as string | undefined)?.toLowerCase(); // free|low|med|high
      const q = ((req.query as Rec).q as string | undefined)?.toLowerCase();
      const imgSupport = sharedClient.modelOptions; // may be null early — enrichment is best-effort
      const models: Rec[] = [];
      for (const fam of data.families ?? []) {
        for (const v of fam.variants ?? [] as Rec[]) {
          const free = /free/i.test((v.cost_tier as string) ?? "");
          if (!authed && !free) continue; // hide paid tiers from the public view
          const serving = imgSupport && v.model_uid ? decomposeModelUid(v.model_uid, new Set(imgSupport.keys())) : null;
          const m = {
            model: v.model_uid,
            label: v.label,
            family: fam.slug,
            aliases: fam.aliases ?? [],
            description: v.description ?? null,
            free,
            recommended: free || v.model_uid === DEVIN_MODEL,
            cost_tier: v.cost_tier ?? null,
            cost_summary: v.cost_summary ?? null,
            context_tokens: v.max_context_tokens ?? null,
            output_tokens: v.max_output_tokens ?? null,
            is_new: !!v.is_new,
            is_beta: !!v.is_beta,
            supports_images: serving?.base != null && imgSupport ? imgSupport.get(serving.base)?.supportsImages ?? null : null,
            served: true,
            default: v.model_uid === DEVIN_MODEL,
          };
          const t = ((v.cost_tier as string) ?? "").toLowerCase();
          if (filter === "free" && !free) continue;
          if (filter === "paid" && free) continue;
          if (filter === "recommended" && !m.recommended) continue;
          if (tier && !(t === "free" ? tier === "free" : t.startsWith(tier))) continue;
          if (q && !`${m.model} ${m.label} ${m.family}`.toLowerCase().includes(q)) continue;
          models.push(m);
        }
      }
      // Specialist agent harnesses — a separate family so orchestration
      // clients can find them by scanning, with their tool surface declared.
      // Filter semantics: no inherent tier of their own (cost follows the
      // model the harness runs), so paid/tier filters exclude them, free
      // includes them, recommended includes only the summarizer.
      if (filter !== "paid" && !tier) {
        for (const a of AGENT_TYPES) {
          if (filter === "recommended" && a.type !== "summarizer") continue;
          if (q && !`${a.model} ${a.label} agent`.toLowerCase().includes(q)) continue;
          models.push({
            model: a.model,
            label: a.label,
            family: "agent",
            aliases: [],
            description: a.description,
            free: true, // no tier of its own — inherits whatever model the harness runs
            recommended: a.type === "summarizer",
            cost_tier: "free",
            cost_summary: "specialist agent harness — cost depends on the model it runs",
            agent_type: a.type,
            agent_tools: a.tools,
            served: true,
            default: false,
          });
        }
      }
      // Public metadata — safe for edge caching. Requests carrying
      // Authorization bypass CF cache by default, so authed callers always
      // get the full (paid-inclusive) view from origin.
      reply.header("Cache-Control", "public, max-age=60");
      return reply.send({
        object: "list",
        served_model: DEVIN_MODEL,
        authenticated: authed,          // false → free models only
        filters: { filter, tier: tier ?? null, q: q ?? null },
        stale,
        count: models.length,
        data: models,
      });
    } catch (e) {
      return openaiError(reply, 502, `catalog unavailable: ${(e as Error).message}`, "upstream_error");
    }
  });

  // Authenticated: per-key access stats — who called what last.
  app.get("/v1/access", async (_req: FastifyRequest, reply: FastifyReply) =>
    reply.send({
      object: "list",
      data: [...accessLog.entries()].map(([key, a]) => ({ key, ...(a as object) })),
    }));

  app.get("/health", async (_req: FastifyRequest, reply: FastifyReply) => {
    const stats = printQueueStats();
    return reply.send({ ok: true, transport: TRANSPORT, running: stats.running, queued: stats.queued, sessions: sessions.size });
  });
}
