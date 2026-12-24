import { mkdir } from "node:fs/promises";
import { ensurePathIgnored, gitAt } from "../utils/git-local-exclude.js";
import { readKitEnv } from "../utils/kit-env.js";
import { HANDOFF_REL } from "../utils/kit-paths.js";
import {
  CLAIMS_RELDIR,
  type ClaimConflict,
  type ClaimOwner,
  type ClaimProbe,
  claimPaths,
  claimPathsOverlap,
  claimsDir,
  readClaims,
  releaseClaims,
} from "./path-claims.js";
import { procParent, procStart } from "./queue-lease.js";

/**
 * HANDOFF write lock (ADR 2026-12-19_parallel-sessions-isolation-model,
 * decision 5): a writer holds an `agent-kit claim` on `.cursor/HANDOFF.md`
 * for its read-modify-write. A second writer waits a bounded time, then
 * fails with the holder named instead of interleaving.
 *
 * In-process CLI writers own the claim by their own pid (they live for the
 * whole write). A claim held by one of this process's ancestors (the agent
 * session that ran this CLI while holding the lock) counts as ours: the
 * write goes ahead without a second claim.
 */

/** Default bounded wait for the HANDOFF write lock. */
export const HANDOFF_LOCK_WAIT_MS = 30_000;

export class HandoffLockHeldError extends Error {
  constructor(readonly conflicts: ClaimConflict[]) {
    super(formatHandoffLockHeld(conflicts));
    this.name = "HandoffLockHeldError";
  }
}

export function formatHandoffLockHeld(conflicts: ClaimConflict[]): string {
  const holders = conflicts.map((c) => {
    const session = c.holder.sessionId ? `, session ${c.holder.sessionId}` : "";
    const on = c.holder.path === HANDOFF_REL ? "" : ` (claim on ${c.holder.path})`;
    return `pid ${c.holder.pid}${session}${on}`;
  });
  return `HANDOFF write lock held by ${[...new Set(holders)].join("; ")}: another session is writing ${HANDOFF_REL}. Retry when it releases (agent-kit claim --list).`;
}

/** Pids above `pid` (Linux `/proc`; empty elsewhere). */
export function ancestorPids(pid: number = process.pid): Set<number> {
  const out = new Set<number>();
  let p = procParent(pid);
  for (let guard = 0; p !== null && p > 1 && guard < 64; guard++) {
    out.add(p);
    p = procParent(p);
  }
  return out;
}

export interface HandoffLockOptions {
  waitMs?: number;
  owner?: ClaimOwner;
  /** Pids whose claim on HANDOFF counts as ours (default: this process's ancestors). */
  ancestors?: Set<number>;
  probe?: Partial<ClaimProbe>;
  env?: NodeJS.ProcessEnv;
}

function selfOwner(env: NodeJS.ProcessEnv): ClaimOwner {
  const sessionId =
    env.CLAUDE_CODE_SESSION_ID?.trim() || readKitEnv("QUEUE_LEASE_SESSION", env)?.trim() || null;
  return { pid: process.pid, start: procStart(process.pid), sessionId };
}

/**
 * Run `write` while holding the HANDOFF write lock of `root`. Throws
 * {@link HandoffLockHeldError} when another live session keeps it past the
 * wait; `write` then never runs.
 */
export async function withHandoffWriteLock<T>(
  root: string,
  write: () => Promise<T>,
  options: HandoffLockOptions = {},
): Promise<T> {
  const owner = options.owner ?? selfOwner(options.env ?? process.env);
  const ancestors = options.ancestors ?? ancestorPids();
  const byAncestor = (c: ClaimConflict) => ancestors.has(c.holder.pid);

  const held = (await readClaims(root, options.probe)).filter(
    (e) => e.state.kind === "live" && e.record && claimPathsOverlap(e.record.path, HANDOFF_REL),
  );
  if (held.length > 0 && held.every((e) => e.record && ancestors.has(e.record.pid))) {
    return write();
  }

  await mkdir(claimsDir(root), { recursive: true });
  await ensurePathIgnored(gitAt(root), root, `${CLAIMS_RELDIR}/`);
  const result = await claimPaths(root, [HANDOFF_REL], owner, {
    probe: options.probe,
    waitMs: options.waitMs ?? HANDOFF_LOCK_WAIT_MS,
  });
  if (!result.ok) {
    if (result.conflicts.every(byAncestor)) return write();
    throw new HandoffLockHeldError(result.conflicts);
  }
  try {
    return await write();
  } finally {
    await releaseClaims(root, [HANDOFF_REL], owner, { probe: options.probe }).catch(() => {});
  }
}
