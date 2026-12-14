// lib/print.js — the print transport: spawn `devin -p` per call. Stateless,
// no streaming, no multi-turn — the fallback when ACP misbehaves.
//
// The prompt is piped on stdin (CLI ≥ v3000.16.11 reads piped stdin when no
// prompt argument is given) — this sidesteps the Windows 32k command-line
// length limit that long transcripts would otherwise hit.
//
// Note: --config works as a global flag here because `-p` print mode accepts
// it after the subcommand too — unlike `devin acp`. The args order below is
// the long-standing verified one; don't reorder without testing.

import { spawnDevin, authRemedy, isAuthError } from "./cli.ts";
import { DEVIN_MODEL, MAX_CONCURRENT, READONLY_CONFIG, REPO_ROOT, TIMEOUT_MS } from "./config.ts";

// Concurrency limiter — print spawns a process per request, so unbounded
// parallelism would mean unbounded processes.
let running = 0;
interface QueueJob {
  fn: () => Promise<string>;
  resolve: (value: string) => void;
  reject: (err: unknown) => void;
}
const queue: QueueJob[] = [];
export function withSlot(fn: () => Promise<string>): Promise<string> {
  return new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    drain();
  });
}
function drain() {
  while (running < MAX_CONCURRENT && queue.length) {
    const job = queue.shift()!;
    running++;
    job.fn().then(job.resolve, job.reject).finally(() => {
      running--;
      drain();
    });
  }
}

/** Queue depth snapshot for /health. */
export function printQueueStats() {
  return { running, queued: queue.length };
}

/**
 * Run one print-mode turn. Resolves to the trimmed stdout text.
 */
export function runDevinPrint(prompt: string, model: string = DEVIN_MODEL): Promise<string> {
  return withSlot(
    () =>
      new Promise((resolve, reject) => {
        const args = [
          "-p",
          "--model", model,
          "--config", READONLY_CONFIG,
          "--respect-workspace-trust", "false",
        ];
        const child = spawnDevin(args, { cwd: REPO_ROOT });
        let out = "", err = "";
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error(`devin timed out after ${TIMEOUT_MS}ms`));
        }, TIMEOUT_MS);
        child.stdout!.on("data", (d: Buffer) => (out += d));
        child.stderr!.on("data", (d: Buffer) => (err += d));
        child.on("error", (e) => { clearTimeout(timer); reject(e); });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (code === 0) resolve(out.trim());
          else {
            const e = new Error(`devin exited ${code}: ${err.trim() || out.trim()}`);
            reject(isAuthError(e) ? new Error(authRemedy(e)) : e);
          }
        });
        child.stdin!.on("error", () => {}); // EPIPE if the child exits early — close event reports it
        child.stdin!.end(prompt);
      }),
  );
}
