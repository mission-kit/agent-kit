import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  acquireDirLock,
  LOCK_STALE_MS,
  type LockOwner,
  readLockOwner,
  releaseDirLock,
  writeLockOwner,
} from "../utils/dir-lock.js";
import { KIT_PATHS } from "../utils/kit-paths.js";
import { processAlive, type QueueLeaseProc } from "./queue-lease.js";

/**
 * Path claims between parallel sessions in one checkout (ADR
 * 2026-12-19_parallel-sessions-isolation-model, decisions 1-4).
 *
 * One lock directory per claimed path prefix under {@link CLAIMS_RELDIR}, with
 * the dir-lock `owner.json` shape plus the claimed path and the owning agent
 * session. The owner is the agent session's pid (never the short-lived CLI
 * process), so a claim lives as long as that session does. Scan, reclaim and
 * write run under one registry mutex: two different prefixes that overlap
 * (`a/` and `a/b.ts`) cannot both pass the check.
 *
 * Enforcement is the exit code of the CLI that wraps this module; a session
 * that never calls it is not stopped.
 */

export const CLAIMS_RELDIR = KIT_PATHS.local.claims;
/** Append-only takeover log inside the claims directory (one JSON line per reclaimed claim). */
export const CLAIM_TAKEOVERS_FILE = "takeovers.ndjson";
const TAKEOVERS_DEFAULT_LIMIT = 20;
/** Agent session pid when `--pid` is not passed. */
export const CLAIM_PID_ENV = "AGENT_KIT_CLAIM_PID";
const REGISTRY_NAME = ".registry";
const DEFAULT_REGISTRY_TIMEOUT_MS = 10_000;

export interface ClaimOwner {
  /** The owning agent session's pid. */
  pid: number;
  /** Linux process start time of `pid` (guards pid reuse), or null. */
  start: string | null;
  sessionId: string | null;
}

export interface ClaimRecord extends LockOwner {
  version: 1;
  /** Workspace-relative POSIX path (`.` is the whole checkout). */
  path: string;
  start: string | null;
  sessionId: string | null;
  claimedAt: number;
}

export type ClaimState = { kind: "live" } | { kind: "stale"; reason: string };

export interface ClaimProbe {
  now: number;
  alive: (proc: QueueLeaseProc) => boolean;
}

export interface ClaimEntry {
  lockDir: string;
  /** null when owner.json is missing or corrupt. */
  record: ClaimRecord | null;
  state: ClaimState;
}

export interface ClaimConflict {
  path: string;
  holder: ClaimRecord;
}

export type ClaimResult =
  | { ok: true; claimed: string[]; refreshed: string[]; reclaimed: ClaimRecord[] }
  | { ok: false; conflicts: ClaimConflict[] };

/** One recorded takeover: who took which path from which stale owner, and when. */
export interface ClaimTakeover {
  at: string;
  path: string;
  reason: string;
  from: { pid: number; sessionId: string | null; updatedAt: string };
  to: { pid: number; sessionId: string | null; paths: string[] };
}

export interface ReleaseResult {
  released: string[];
  notOwned: ClaimConflict[];
  missing: string[];
}

export interface ClaimOptions {
  probe?: Partial<ClaimProbe>;
  /** Registry mutex wait (default 10 s). */
  timeoutMs?: number;
  /**
   * Keep retrying a refused claim for up to this many ms (default 0: answer
   * at once). The last refusal is returned when the wait runs out.
   */
  waitMs?: number;
}

const CLAIM_WAIT_RETRY_MS = 500;

function defaultProbe(probe: Partial<ClaimProbe> = {}): ClaimProbe {
  return { now: probe.now ?? Date.now(), alive: probe.alive ?? processAlive };
}

export function claimsDir(root: string): string {
  return path.join(root, CLAIMS_RELDIR);
}

/** Flat lock directory name for a normalized path (never nested dirs). */
export function claimLockDir(root: string, claimPath: string): string {
  const digest = createHash("sha256").update(claimPath).digest("hex").slice(0, 16);
  return path.join(claimsDir(root), `${digest}.lock`);
}

/**
 * Workspace-relative POSIX form of `input` (resolved against `cwd`). Throws
 * when the path leaves the workspace. The workspace root itself is `.`.
 */
export function normalizeClaimPath(root: string, input: string, cwd = root): string {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Empty claim path.");
  const rel = path.relative(path.resolve(root), path.resolve(cwd, trimmed));
  if (rel === "") return ".";
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Claim path ${input} is outside the workspace ${root}.`);
  }
  return rel.split(path.sep).join("/");
}

/** Prefix overlap in either direction, on path-segment boundaries. */
export function claimPathsOverlap(a: string, b: string): boolean {
  if (a === "." || b === ".") return true;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Same owner: same agent pid (same start time when both recorded) and, when
 * both carry one, the same session id. A shared queue-lease session alone is
 * not ownership: a driver and its workers share it.
 */
export function sameClaimOwner(record: ClaimRecord, owner: ClaimOwner): boolean {
  if (record.pid !== owner.pid) return false;
  if (record.start && owner.start && record.start !== owner.start) return false;
  if (record.sessionId && owner.sessionId && record.sessionId !== owner.sessionId) return false;
  return true;
}

/**
 * Pure staleness decision (ADR decision 4). A dead owner pid is stale at once;
 * a live owner silent past {@link LOCK_STALE_MS} (owner `updatedAt` and lock
 * dir mtime both old) is stale too; a missing or corrupt owner file waits for
 * the mtime gate (a peer may be publishing it).
 */
export function decideClaimState(
  record: ClaimRecord | null,
  lockMtimeMs: number,
  probe: ClaimProbe,
): ClaimState {
  const mtimeStale = probe.now - lockMtimeMs > LOCK_STALE_MS;
  if (!record) {
    return mtimeStale ? { kind: "stale", reason: "unreadable owner file" } : { kind: "live" };
  }
  if (!probe.alive({ pid: record.pid, start: record.start })) {
    return { kind: "stale", reason: `owner pid ${record.pid} is gone` };
  }
  if (probe.now - record.updatedAt >= LOCK_STALE_MS && mtimeStale) {
    return {
      kind: "stale",
      reason: `owner pid ${record.pid} silent for more than ${Math.round(LOCK_STALE_MS / 60_000)} min`,
    };
  }
  return { kind: "live" };
}

function asRecord(owner: ClaimRecord | null): ClaimRecord | null {
  if (!owner) return null;
  if (owner.version !== 1 || typeof owner.path !== "string") return null;
  return owner;
}

/** Every claim in the checkout with its state. Read-only. */
export async function readClaims(
  root: string,
  probe: Partial<ClaimProbe> = {},
  dir: string = claimsDir(root),
): Promise<ClaimEntry[]> {
  const p = defaultProbe(probe);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const entries: ClaimEntry[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".lock") || name.startsWith(".")) continue;
    const lockDir = path.join(dir, name);
    let mtimeMs: number;
    try {
      const s = await stat(lockDir);
      if (!s.isDirectory()) continue;
      mtimeMs = s.mtimeMs;
    } catch {
      continue;
    }
    const record = asRecord(await readLockOwner<ClaimRecord>(lockDir));
    entries.push({ lockDir, record, state: decideClaimState(record, mtimeMs, p) });
  }
  return entries;
}

async function withRegistry<T>(
  root: string,
  timeoutMs: number | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const dir = claimsDir(root);
  await mkdir(dir, { recursive: true });
  const release = await acquireDirLock(path.join(dir, REGISTRY_NAME), {
    timeoutMs: timeoutMs ?? DEFAULT_REGISTRY_TIMEOUT_MS,
    timeoutMessage: () =>
      `Timed out waiting for the claims registry (${CLAIMS_RELDIR}/${REGISTRY_NAME}.lock).`,
  });
  try {
    return await fn();
  } finally {
    await release();
  }
}

/**
 * Claim normalized `paths` for `owner`. All or nothing: any overlap with a
 * live claim of another owner refuses every path and writes nothing. Stale
 * overlapping claims are removed (returned in `reclaimed`); a path the owner
 * already holds is refreshed (`updatedAt`).
 */
export async function claimPaths(
  root: string,
  paths: string[],
  owner: ClaimOwner,
  options: ClaimOptions = {},
): Promise<ClaimResult> {
  const deadline = Date.now() + Math.max(0, options.waitMs ?? 0);
  for (;;) {
    const result = await claimOnce(root, paths, owner, options);
    if (result.ok || Date.now() >= deadline) return result;
    await new Promise((r) =>
      setTimeout(r, Math.min(CLAIM_WAIT_RETRY_MS, Math.max(1, deadline - Date.now()))),
    );
  }
}

async function claimOnce(
  root: string,
  paths: string[],
  owner: ClaimOwner,
  options: ClaimOptions,
): Promise<ClaimResult> {
  const wanted = [...new Set(paths)];
  return withRegistry(root, options.timeoutMs, async () => {
    const probe = defaultProbe(options.probe);
    const entries = await readClaims(root, probe);
    const conflicts: ClaimConflict[] = [];
    const reclaim: ClaimEntry[] = [];
    for (const entry of entries) {
      const overlapping = entry.record
        ? wanted.filter((p) => claimPathsOverlap(p, (entry.record as ClaimRecord).path))
        : [];
      if (entry.state.kind === "stale") {
        if (overlapping.length > 0) reclaim.push(entry);
        continue;
      }
      if (!entry.record || sameClaimOwner(entry.record, owner)) continue;
      for (const p of overlapping) conflicts.push({ path: p, holder: entry.record });
    }
    if (conflicts.length > 0) return { ok: false, conflicts };

    const takenAt = new Date(probe.now).toISOString();
    for (const entry of reclaim) {
      await rm(entry.lockDir, { recursive: true, force: true });
      if (entry.record && entry.state.kind === "stale") {
        await recordTakeover(root, {
          at: takenAt,
          path: entry.record.path,
          reason: entry.state.reason,
          from: {
            pid: entry.record.pid,
            sessionId: entry.record.sessionId,
            updatedAt: new Date(entry.record.updatedAt).toISOString(),
          },
          to: { pid: owner.pid, sessionId: owner.sessionId, paths: wanted },
        });
      }
    }

    const claimed: string[] = [];
    const refreshed: string[] = [];
    const now = Date.now();
    for (const p of wanted) {
      const lockDir = claimLockDir(root, p);
      const held = entries.find(
        (e) =>
          e.lockDir === lockDir &&
          e.state.kind === "live" &&
          e.record?.path === p &&
          sameClaimOwner(e.record, owner),
      );
      if (held?.record) {
        await writeLockOwner(lockDir, { ...held.record, updatedAt: now });
        refreshed.push(p);
        continue;
      }
      // A stale or corrupt dir under this exact name that overlapped nothing
      // readable (missing owner) is cleared before the fresh publish.
      await rm(lockDir, { recursive: true, force: true });
      await mkdir(lockDir, { recursive: false });
      const record: ClaimRecord = {
        version: 1,
        path: p,
        pid: owner.pid,
        start: owner.start,
        sessionId: owner.sessionId,
        uuid: randomUUID(),
        claimedAt: now,
        updatedAt: now,
      };
      await writeLockOwner(lockDir, record);
      claimed.push(p);
    }
    return {
      ok: true,
      claimed,
      refreshed,
      reclaimed: reclaim.flatMap((e) => (e.record ? [e.record] : [])),
    };
  });
}

/**
 * Release the owner's claims on `paths` (exact normalized paths), or every
 * claim the owner holds when `paths` is null. A path held by someone else is
 * left alone and reported in `notOwned`.
 */
export async function releaseClaims(
  root: string,
  paths: string[] | null,
  owner: ClaimOwner,
  options: ClaimOptions = {},
): Promise<ReleaseResult> {
  return withRegistry(root, options.timeoutMs, async () => {
    const entries = await readClaims(root, options.probe);
    const released: string[] = [];
    const notOwned: ClaimConflict[] = [];
    const missing: string[] = [];
    const targets =
      paths === null ? entries.filter((e) => e.record && sameClaimOwner(e.record, owner)) : [];
    if (paths !== null) {
      for (const p of [...new Set(paths)]) {
        const entry = entries.find((e) => e.record?.path === p);
        if (!entry?.record) missing.push(p);
        else if (!sameClaimOwner(entry.record, owner))
          notOwned.push({ path: p, holder: entry.record });
        else targets.push(entry);
      }
    }
    for (const entry of targets) {
      const record = entry.record as ClaimRecord;
      await releaseDirLock(entry.lockDir, record.uuid);
      released.push(record.path);
    }
    return { released, notOwned, missing };
  });
}

async function recordTakeover(root: string, takeover: ClaimTakeover): Promise<void> {
  try {
    await appendFile(
      path.join(claimsDir(root), CLAIM_TAKEOVERS_FILE),
      `${JSON.stringify(takeover)}\n`,
      "utf8",
    );
  } catch {
    // The takeover itself already happened; a failed log line never undoes it.
  }
}

/** The most recent recorded takeovers, newest last. Read-only; unreadable lines are skipped. */
export async function readTakeovers(
  root: string,
  limit = TAKEOVERS_DEFAULT_LIMIT,
): Promise<ClaimTakeover[]> {
  let text: string;
  try {
    text = await readFile(path.join(claimsDir(root), CLAIM_TAKEOVERS_FILE), "utf8");
  } catch {
    return [];
  }
  const out: ClaimTakeover[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const t = JSON.parse(line) as ClaimTakeover;
      if (typeof t.path === "string" && t.from && t.to) out.push(t);
    } catch {}
  }
  return out.slice(-Math.max(0, limit));
}
