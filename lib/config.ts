// lib/config.js — single source of truth for environment-driven settings.
// Everything reads from process.env exactly once, here; the rest of the shim
// imports values, never re-parses. Startup effects that must happen before
// anything spawns (permission-profile staging, workspace dirs) also live
// here so ordering is explicit.
//
// SECRETS HYGIENE: API keys are loaded into memory here and NEVER logged or
// written to disk. `.env` is gitignored; `.env.example` documents the shape.

import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DEVIN_MODEL = process.env.DEVIN_MODEL ?? "swe-2-high";

// SHIM_CONFIG selects the permission profile passed via --config:
//   safe     — local machine read-only; MCP tools allowed (default)
//   readonly — additionally denies mcp__* (no remote actions at all)
//   headless — internet-facing assistant posture: ALL local machine access
//              denied (no fs read/grep/glob/exec/write, no MCP), web tools
//              (search/fetch/browser) stay available for research. Use this
//              whenever untrusted users can reach the shim — host files are
//              otherwise exfiltrable through plain chat (verified 2026-12).
const VALID_PROFILES = new Set(["safe", "readonly", "headless"]);
export const SHIM_CONFIG = process.env.SHIM_CONFIG ?? "safe";
if (!VALID_PROFILES.has(SHIM_CONFIG)) {
  console.error(`[devin-shim] FATAL: unknown SHIM_CONFIG "${SHIM_CONFIG}" (valid: ${[...VALID_PROFILES].join(", ")})`);
  process.exit(1);
}

// The CLI treats --config as its user config file and writes state back
// into it (org id, shell setup, theme — observed on v3000.17). The repo's
// permission profiles must stay pristine, so the shim hands the CLI a
// disposable copy under .data/ (gitignored), recopied at every startup.
const PROFILE_SRC = path.join(REPO_ROOT, `devin-${SHIM_CONFIG}.json`);
export const READONLY_CONFIG = path.join(REPO_ROOT, ".data", `devin-${SHIM_CONFIG}.runtime.json`);
try {
  fs.mkdirSync(path.join(REPO_ROOT, ".data"), { recursive: true });
  fs.copyFileSync(PROFILE_SRC, READONLY_CONFIG);
} catch (e) {
  console.error(`[devin-shim] FATAL: cannot stage permission profile ${PROFILE_SRC}: ${(e as Error).message}`);
  process.exit(1);
}

export const TRANSPORT = process.env.TRANSPORT ?? "acp"; // "acp" | "print"
export const PORT = Number(process.env.PORT ?? 8787);
export const HOST = process.env.HOST ?? "127.0.0.1";

// SHIM_API_KEY accepts one or more keys, comma-separated; each entry may be
// "name:key" (name becomes the access-log identity) or a bare "key" (identity
// = first 6 chars). Alternatively, one key per env line via
// SHIM_API_KEY_<NAME>=<secret>. Both forms combine. Keys are never logged.
export const API_KEYS = new Map<string, string>(); // secret -> label
for (const e of (process.env.SHIM_API_KEY ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
  const i = e.indexOf(":");
  if (i > 0) API_KEYS.set(e.slice(i + 1), e.slice(0, i));
  else API_KEYS.set(e, `key:${e.slice(0, 6)}…`);
}
for (const [k, v] of Object.entries(process.env)) {
  const m = /^SHIM_API_KEY_([A-Za-z0-9_-]+)$/.exec(k);
  if (m && v?.trim()) API_KEYS.set(v.trim(), m[1].toLowerCase());
}

export const TIMEOUT_MS = Number(process.env.DEVIN_TIMEOUT_MS ?? 8 * 60 * 1000);
export const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT ?? 2);
export const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS ?? 30 * 60 * 1000);

// Workspace root handed to sessions and the agent's persona. Defaults keep
// the shim a plain assistant: neutral cwd (not the repo) + "smart" mode.
export const ACP_CWD = process.env.ACP_CWD ?? path.join(os.tmpdir(), "devin-shim-workspace");
export const ACP_MODE = process.env.ACP_MODE ?? "smart"; // "ask" = Q&A only (no tools)
// Persona used when the client declares its own function tools (OpenClaw,
// Directus AI, etc.). Those clients execute calls themselves, so the agent's
// built-in tools only cause narration/failed attempts — "ask" strips them.
export const ACP_TOOLS_MODE = process.env.ACP_TOOLS_MODE ?? "ask";

// Auth-recovery handoff: on "Not logged in", pop a console window running
// `devin auth login` (the flow is interactive and needs a real TTY).
export const AUTO_LOGIN = !/^(0|false|off)$/i.test(process.env.DEVIN_AUTO_LOGIN ?? "");

// Embeddings passthrough proxy target (the CLI exposes no embedding model).
export const EMB_UPSTREAM = process.env.EMBEDDINGS_UPSTREAM ?? null;
export const EMB_KEY = process.env.EMBEDDINGS_KEY ?? null;

// Data directories — everything mutable lives under .data/ (gitignored).
export const DATA_DIR = path.join(REPO_ROOT, ".data");
export const FILES_DIR = path.join(DATA_DIR, "files");
export const IMAGES_DIR = path.join(DATA_DIR, "images");
fs.mkdirSync(ACP_CWD, { recursive: true });
fs.mkdirSync(FILES_DIR, { recursive: true });
fs.mkdirSync(IMAGES_DIR, { recursive: true });
