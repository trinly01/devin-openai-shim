// lib/sessions.js — conversation-session bookkeeping: convKey -> ACP session
// mapping, disk persistence, TTL eviction. Owns no protocol knowledge beyond
// "a client can close a session" — the restore/attach orchestration lives in
// the generation layer where the prompt flow is.
//
// Persistence rationale: the CLI keeps sessions in its own daemon-backed
// store, so `session/load` can reattach them into any later acp process —
// multi-turn continuity survives shim restarts. The on-disk map is capped at
// 200 entries; beyond that the restore hit-rate isn't worth the file.

import path from "node:path";
import fs from "node:fs";
import { DATA_DIR, SESSION_TTL_MS } from "./config.ts";
import type { AcpClient } from "./acp.ts";

export interface SessionEntry {
  sessionId: string | null;
  /** True once the CLI-side session holds prior turns. */
  hasHistory?: boolean;
  /** Serialize concurrent prompts per conversation. */
  busy?: Promise<unknown>;
  touched: number;
  /** Set when the entry was restored from disk after a shim restart. */
  restored?: boolean;
  client?: AcpClient;
}

/** key -> session bookkeeping entry */
export const sessions = new Map<string, SessionEntry>();

const sessionsPath = path.join(DATA_DIR, "sessions.json");
try {
  const stored = JSON.parse(fs.readFileSync(sessionsPath, "utf8")) as Record<string, { sessionId?: string; touched?: number }>;
  for (const [k, v] of Object.entries(stored)) {
    if (v?.sessionId) sessions.set(k, { sessionId: v.sessionId, hasHistory: true, touched: v.touched ?? Date.now(), restored: true });
  }
} catch { /* fresh store */ }

let persistTimer: ReturnType<typeof setTimeout> | null = null;
/** Debounced best-effort write of the session map (500ms). */
export function persistSessions() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      const entries = [...sessions.entries()]
        .filter(([, s]) => s.sessionId)
        .sort((a, b) => b[1].touched - a[1].touched)
        .slice(0, 200); // cap: beyond this the restore hit-rate isn't worth the file
      fs.writeFileSync(sessionsPath, JSON.stringify(Object.fromEntries(
        entries.map(([k, s]) => [k, { sessionId: s.sessionId, touched: s.touched }]),
      )));
    } catch { /* persistence is best-effort */ }
  }, 500);
  persistTimer.unref?.();
}

/** Fetch-or-create the bookkeeping entry for a conversation key. */
export function getSession(key: string): SessionEntry {
  let s = sessions.get(key);
  if (!s) {
    s = { sessionId: null, touched: Date.now() };
    sessions.set(key, s);
  }
  s.touched = Date.now();
  return s;
}

// Idle eviction: drop the mapping and free the CLI-side session resources.
setInterval(() => {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [k, s] of sessions) {
    if (s.touched < cutoff) {
      sessions.delete(k);
      if (s.sessionId) s.client?.closeSession(s.sessionId);
      persistSessions();
    }
  }
}, 60_000).unref();

/**
 * thought/speed/mode join the conversation key: switching any of them starts
 * a parallel conversation instead of silently reconfiguring the shared one.
 * Newline-separated — none of the components can contain newlines.
 */
export function sessionKey(model: string, thought: string | null, speed: string | null, mode: string, convKey: string): string {
  return `${model}\n${thought ?? ""}\n${speed ?? ""}\n${mode}\n${convKey}`;
}
