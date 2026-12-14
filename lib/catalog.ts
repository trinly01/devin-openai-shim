// lib/catalog.js — account model catalog: fetching (`devin models list`),
// caching, and request-model validation. Effectful (spawns the CLI) but
// self-contained; a 5-minute cache with stale-on-error fallback keeps the
// hot path off the subprocess.

import { spawnDevin, authRemedy, isAuthError } from "./cli.ts";
import { isVirtualAgentModel } from "./agenttypes.ts";
import { DEVIN_MODEL, REPO_ROOT } from "./config.ts";

const CATALOG_TTL_MS = 5 * 60 * 1000;

export interface CatalogVariant {
  model_uid?: string;
  [key: string]: unknown;
}
export interface CatalogFamily {
  variants?: CatalogVariant[];
  [key: string]: unknown;
}
export interface CatalogData {
  families?: CatalogFamily[];
  [key: string]: unknown;
}
export interface CatalogCache {
  at: number;
  data: CatalogData;
  stale: boolean;
}

let catalogCache: CatalogCache | null = null;

function runModelsList(): Promise<CatalogData> {
  return new Promise((resolve, reject) => {
    const child = spawnDevin(["models", "list", "--format", "json"], { cwd: REPO_ROOT });
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("models list timed out")); }, 30_000);
    child.stdout!.on("data", (d: Buffer) => (out += d));
    child.stderr!.on("data", (d: Buffer) => (err += d));
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const e = new Error(err.trim() || `devin models list exited ${code}`);
        return reject(isAuthError(e) ? new Error(authRemedy(e)) : e);
      }
      try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
    });
  });
}

/**
 * The account catalog, cached for 5 minutes. On fetch failure the last good
 * snapshot is served flagged `stale`; with no snapshot at all the error
 * propagates (callers degrade to default-model-only behavior).
 */
export async function getCatalog(): Promise<CatalogCache> {
  if (catalogCache && Date.now() - catalogCache.at <= CATALOG_TTL_MS) return catalogCache;
  try {
    catalogCache = { at: Date.now(), data: await runModelsList(), stale: false };
  } catch (e) {
    if (catalogCache) { catalogCache.stale = true; return catalogCache; }
    throw e;
  }
  return catalogCache;
}

/**
 * Request `model` -> a servable model id. Any model in the account catalog
 * is accepted; unknown ids are a 404. When the catalog itself is unreachable
 * only DEVIN_MODEL is servable — it's the one model whose existence doesn't
 * depend on a successful models list.
 */
export async function resolveModel(requested?: string): Promise<{ model: string; error?: undefined } | { error: string; model?: undefined }> {
  if (!requested || requested === DEVIN_MODEL) return { model: requested || DEVIN_MODEL };
  // Virtual agent models are closed static vocabulary — they exist whether
  // or not the catalog is reachable, because their process doesn't depend
  // on the account model list at all.
  if (isVirtualAgentModel(requested)) return { model: requested };
  try {
    const { data } = await getCatalog();
    for (const fam of data.families ?? [])
      for (const v of fam.variants ?? [])
        if (v.model_uid === requested) return { model: requested };
    return { error: `model '${requested}' not found — see GET /v1/catalog for available models (default '${DEVIN_MODEL}')` };
  } catch {
    return { error: `model '${requested}' can't be verified (catalog unavailable); only '${DEVIN_MODEL}' is servable` };
  }
}
