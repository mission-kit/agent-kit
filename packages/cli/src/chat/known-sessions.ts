import { readFileSync } from "node:fs";
import path from "node:path";
import { defaultExec } from "../plan-loop/gate-exit.js";
import { listTranscriptTimes, parseWorktreePorcelain } from "../plan-loop/live-roster.js";
import { readClaims } from "../plan-loop/path-claims.js";
import { readQueueLease } from "../plan-loop/queue-lease.js";
import { SESSION_HOURS_RELPATH } from "../usage/session-hours.js";
import { isSessionId } from "./store.js";

/**
 * Session ids the kit has seen in this repository: in its main checkout and its linked
 * worktrees, the owners of path claims, the holder of the queue lease, the sessions its hooks
 * recorded in the last 48 hours, and the saved Claude Code chats (file names only).
 *
 * Seen is not running: an ended session is known too, because it can be resumed.
 */
export async function observedSessions(root: string, home?: string): Promise<Set<string>> {
  const list = await defaultExec("git", ["worktree", "list", "--porcelain"], { cwd: root });
  const checkouts = new Set([
    root,
    ...(list.code === 0 ? parseWorktreePorcelain(list.stdout).map((w) => w.path) : []),
  ]);
  const ids = new Set<string>();
  for (const checkout of checkouts) {
    const lease = readQueueLease(checkout);
    const seen = [
      ...(await readClaims(checkout)).map((c) => c.record?.sessionId),
      ...(listTranscriptTimes(checkout, home) ?? []).map((t) => t.id),
      ...sessionsWithHours(checkout),
      lease && lease !== "corrupt" ? lease.session : null,
    ];
    for (const id of seen) if (typeof id === "string" && isSessionId(id)) ids.add(id);
  }
  return ids;
}

function sessionsWithHours(checkout: string): string[] {
  try {
    return Object.keys(
      JSON.parse(readFileSync(path.join(checkout, SESSION_HOURS_RELPATH), "utf8")) ?? {},
    );
  } catch {
    return [];
  }
}
