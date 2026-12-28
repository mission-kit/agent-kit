/** Who works in the repository right now. Moving the files under a live session loses its writes. */
import path from "node:path";
import { collectLiveRoster, type LiveRoster } from "../plan-loop/live-roster.js";
import { readClaims } from "../plan-loop/path-claims.js";
import { inspectQueueLease } from "../plan-loop/queue-lease.js";
import { mapOldPath, NEW_ROOT, OLD_ROOT } from "./mapping.js";

export interface HolderDeps {
  /** Folder that holds the lease and the claims; default: the 6.x one. */
  kitRoot?: string;
  roster?: (root: string) => Promise<Pick<LiveRoster, "rows">>;
}

/**
 * One line per queue lease, path claim or agent session that is not the caller's own. The
 * lease and the claims are read from `kitRoot`, whatever folder this CLI writes.
 */
export async function repositoryHolders(root: string, deps: HolderDeps = {}): Promise<string[]> {
  const holders: string[] = [];
  const at = (rel: string) => {
    const old = `${OLD_ROOT}/${rel}`;
    return deps.kitRoot === NEW_ROOT ? (mapOldPath(old)?.to ?? old) : old;
  };
  const lease = inspectQueueLease(root, { rel: at("context/run-plan-all.lock") });
  if (lease.kind === "held") holders.push(`the run queue is ${lease.reason}`);
  const claims = await readClaims(root, {}, path.join(root, at("context/claims")));
  for (const claim of claims) {
    if (claim.state.kind !== "live") continue;
    holders.push(`${claim.record?.path ?? "a path"} is claimed by pid ${claim.record?.pid ?? "?"}`);
  }
  const roster = await (deps.roster ?? collectLiveRoster)(root).catch(() => ({ rows: [] }));
  for (const row of roster.rows) {
    if (row.self || row.leaseHolder || row.worktree) continue;
    holders.push(`another agent session is open here (${row.role}, pid ${row.pid ?? "?"})`);
  }
  return holders;
}
