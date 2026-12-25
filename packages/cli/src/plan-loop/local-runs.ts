/**
 * Host marker for kit runs that use a local model: one local run at a time
 * (ADR 2026-12-19 auto tier routing point 3). Each CLI process that starts a
 * local session keeps `<pid>.json` in a per-user directory until it exits; a
 * marker whose process is gone is ignored. Only the tier resolver reads it, so
 * an explicit `--backend local` is unchanged.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { procStart } from "./queue-lease.js";

export function localRunsDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_RUNTIME_DIR?.trim();
  return base
    ? path.join(base, "agent-kit-local-runs")
    : path.join(os.tmpdir(), `agent-kit-local-runs-${process.getuid?.() ?? "user"}`);
}

const claimed = new Set<string>();

/** Mark this process as a local run until it exits. Best effort: never throws. */
export function claimLocalRun(dir: string = localRunsDir()): void {
  const file = path.join(dir, `${process.pid}.json`);
  if (claimed.has(file)) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // A stale file of a reused pid goes first; "wx" never writes through a link
    // someone else left in a shared temporary directory.
    rmSync(file, { force: true });
    writeFileSync(file, JSON.stringify({ pid: process.pid, start: procStart(process.pid) }), {
      mode: 0o600,
      flag: "wx",
    });
    claimed.add(file);
    process.once("exit", () => rmSync(file, { force: true }));
  } catch {
    // No marker: the other run sees this host as free, as before the marker existed.
  }
}

function alive(pid: number, start: unknown): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  const now = procStart(pid);
  return typeof start !== "string" || now === null || now === start;
}

/** Pid of another live kit run that uses a local model on this host, or null. */
export function otherLocalRun(dir: string = localRunsDir()): number | null {
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of files) {
    const pid = Number(/^(\d+)\.json$/.exec(name)?.[1] ?? Number.NaN);
    if (!Number.isInteger(pid) || pid === process.pid) continue;
    try {
      const marker = JSON.parse(readFileSync(path.join(dir, name), "utf8")) as { start?: unknown };
      if (alive(pid, marker.start)) return pid;
      // Left by a process that was killed before it could remove its marker.
      rmSync(path.join(dir, name), { force: true });
    } catch {
      // Unreadable or removed meanwhile: not a live run.
    }
  }
  return null;
}
