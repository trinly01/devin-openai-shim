// lib/cli.js — everything about locating and spawning the Devin CLI binary,
// plus the auth-failure recovery path. This is the ONLY module that knows
// where the binary lives; transports build their spawn args on top of it.
//
// Hard-won invariants (do not regress):
//  - ACP_BACKEND must be stripped from child env: when set (always true
//    inside Devin Desktop shells), the CLI ignores credentials.toml and
//    every command reports "Not logged in".
//  - `--config` is a GLOBAL flag and must precede the subcommand
//    (`devin --config x.json acp` — `devin acp --config` is rejected).
//  - Windows can't spawn .cmd/.bat shims without shell:true.

import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { AUTO_LOGIN, SHIM_CONFIG } from "./config.ts";
import { startEgressProxy } from "./netproxy.ts";

// Headless egress enforcement: the CLI honors HTTP_PROXY/HTTPS_PROXY for ALL
// its traffic (verified empirically), so routing children through the
// shim-embedded filtering proxy gives complete network control — including
// post-DNS-resolution private-IP blocking, which Fetch() URL rules cannot
// express. Disable with SHIM_EGRESS_PROXY=off. The proxy listens on loopback
// with an ephemeral port; if it cannot start, children spawn WITHOUT it —
// the Fetch() deny rules remain as the fallback layer.
const proxyEnv: Record<string, string> = {};
if (SHIM_CONFIG === "headless" && !/^(0|false|off)$/i.test(process.env.SHIM_EGRESS_PROXY ?? "")) {
  try {
    const proxy = await startEgressProxy((m) => console.error(m));
    const purl = `http://127.0.0.1:${proxy.port}`;
    for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) proxyEnv[k] = purl;
    console.error(`[devin-shim] egress proxy on 127.0.0.1:${proxy.port} — headless network enforcement active`);
  } catch (e) {
    console.error(`[devin-shim] WARN: egress proxy failed to start — Fetch() rules are the only network control: ${(e as Error).message}`);
  }
}

function findOnPath(exe: string): string | null {
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat"] : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, exe + ext);
      try {
        fs.accessSync(p, fs.constants.X_OK);
        return p;
      } catch {}
    }
  }
  return null;
}

function resolveDevinBin(): string | null {
  const override = process.env.DEVIN_BIN?.trim();
  if (override) {
    // Explicit path: must exist. Bare name: resolve against PATH.
    if (/[/\\]/.test(override)) return fs.existsSync(override) ? override : null;
    return findOnPath(override);
  }
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    const bundled = path.join(
      localAppData, "Programs", "Devin", "resources", "app",
      "extensions", "windsurf", "devin", "bin", "devin.exe",
    );
    if (fs.existsSync(bundled)) return bundled;
  }
  return findOnPath("devin");
}

const resolvedBin = resolveDevinBin();
if (!resolvedBin) {
  console.error(
    "[devin-shim] FATAL: Devin CLI not found. Install Devin Desktop or the " +
      "standalone CLI, run `devin auth login`, or set DEVIN_BIN in .env to the binary path.",
  );
  process.exit(1);
}
export const DEVIN_BIN: string = resolvedBin;
// Windows cannot spawn .cmd/.bat shims without a shell — only applies if PATH
// resolution landed on a wrapper rather than devin.exe itself.
export const DEVIN_NEEDS_SHELL =
  process.platform === "win32" && [".cmd", ".bat"].includes(path.extname(DEVIN_BIN).toLowerCase());

// ACP_BACKEND is set inside Devin Desktop sessions; if the spawned CLI sees it
// it ignores the on-disk credentials and demands ACP-host auth instead.
// When the egress proxy is active it must be the ONLY proxy the child sees —
// a pre-existing corporate proxy var would bypass or chain past the filter.
const stripProxy = Object.keys(proxyEnv).length > 0;
export const CHILD_ENV = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      k !== "ACP_BACKEND" && !(stripProxy && /^(https?|all)_proxy$/i.test(k))),
  ),
  ...proxyEnv,
};

/** Spawn the CLI with the standard child environment. */
export function spawnDevin(args: string[], opts: import("node:child_process").SpawnOptions = {}) {
  return spawn(DEVIN_BIN, args, {
    windowsHide: true,
    env: CHILD_ENV,
    shell: DEVIN_NEEDS_SHELL,
    ...opts,
  });
}

// ---------------------------------------------------------------------------
// Auth recovery: when a spawned CLI reports "Not logged in", pop a real
// console window running `devin auth login` on the user's desktop. The login
// flow is interactive (browser PKCE or manual token) and needs a TTY — it
// cannot be driven headlessly — so the window is the honest handoff.
// Debounced so a burst of failing requests opens a single window.
// ---------------------------------------------------------------------------

export const isAuthError = (e: unknown): boolean =>
  /not logged in|auth(entication)? (required|failed|error)|\bunauthorized\b/i.test((e as Error)?.message ?? String(e));

const AUTH_LOGIN_DEBOUNCE_MS = 60_000;
let lastLoginLaunch = 0;

export function triggerAuthLogin() {
  if (!AUTO_LOGIN) return false;
  const now = Date.now();
  if (now - lastLoginLaunch < AUTH_LOGIN_DEBOUNCE_MS) return false;
  lastLoginLaunch = now;
  if (process.platform !== "win32") {
    console.warn("[devin-shim] auth required — run `devin auth login` in a terminal");
    return false;
  }
  // start "<title>" opens a real console window; cmd /k keeps it open so the
  // user sees the outcome. Inner doubled quotes survive cmd's quote stripping.
  spawn(
    `start "Devin Login" cmd /k ""${DEVIN_BIN}" auth login"`,
    { shell: true, detached: true, stdio: "ignore", windowsHide: true, env: CHILD_ENV },
  ).unref();
  console.log("[devin-shim] auth failure — launched `devin auth login` window");
  return true;
}

/** Annotate the surfaced error and kick the login window when appropriate. */
export function authRemedy(e: Error): string {
  return triggerAuthLogin()
    ? `${e.message} — login window launched; complete it, then retry`
    : e.message;
}
