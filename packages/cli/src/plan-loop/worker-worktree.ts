import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { CLI_DIST_ENTRY_REL, KIT_CLI_PACKAGE_NAME } from "../lifecycle/cli-dist-stamp.js";
import { ensurePathIgnored, gitAt, type LocalGitFn } from "../utils/git-local-exclude.js";
import { KIT_PATHS } from "../utils/kit-paths.js";
import type { ClaimOwner } from "./path-claims.js";
import { processAlive, type QueueLeaseProc } from "./queue-lease.js";

/**
 * CLI-owned worker worktrees (ADR 2026-12-19_parallel-sessions-isolation-model,
 * plan parallel-sessions-isolation i4): `agent-kit worktree new` names the
 * worktree after the plan and to-do, never lands in a path that exists
 * already (a live process or a live registered owner is named as the
 * collision), and registers the owner under {@link WORKTREES_RELDIR} of the
 * main checkout.
 */

export const WORKTREES_RELDIR = KIT_PATHS.local.worktrees;
const MAX_SUFFIX = 20;

export interface WorktreeRecord {
  version: 1;
  path: string;
  branch: string;
  base: string;
  plan: string;
  todo: string | null;
  pid: number | null;
  start: string | null;
  sessionId: string | null;
  createdAt: string;
}

export interface WorktreeCollision {
  path: string;
  reason: string;
}

export type NewWorktreeResult =
  | {
      ok: true;
      path: string;
      branch: string;
      base: string;
      collisions: WorktreeCollision[];
      /** Factory checkout only: where to build and what never to rebuild. */
      buildHint: string | null;
    }
  | { ok: false; error: string; collisions: WorktreeCollision[] };

export interface NewWorktreeOptions {
  plan: string;
  todo?: string | null;
  base?: string | null;
  branch?: string | null;
  /** Parent directory for worker worktrees (default `<repo>-worktrees` beside the repo). */
  parent?: string | null;
  owner: ClaimOwner | null;
}

export interface NewWorktreeDeps {
  git?: LocalGitFn;
  /** Live pids whose working directory is inside `dir` (the `sessions --live` worktree rows). */
  livePids: (dir: string) => Promise<number[]>;
  alive?: (proc: QueueLeaseProc) => boolean;
  now?: () => Date;
  exists?: (p: string) => boolean;
}

/** `parallel-sessions-isolation-2026-11-30.plan.md` + `i4` -> `parallel-sessions-isolation-2026-11-30-i4`. */
export function worktreeSlug(plan: string, todo?: string | null): string {
  const clean = (s: string) =>
    s
      .trim()
      .replace(/\.plan\.md$/i, "")
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "");
  const base = clean(path.basename(plan));
  const t = todo ? clean(todo) : "";
  const slug = t ? `${base}-${t}` : base;
  if (!slug) throw new Error("A worktree needs a plan id (--plan).");
  return slug;
}

export function defaultWorktreeParent(root: string): string {
  return path.join(path.dirname(root), `${path.basename(root)}-worktrees`);
}

export function worktreeRecordPath(root: string, worktreePath: string): string {
  return path.join(root, WORKTREES_RELDIR, `${path.basename(worktreePath)}.json`);
}

async function readRecord(file: string): Promise<WorktreeRecord | null> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as WorktreeRecord;
    return parsed && parsed.version === 1 && typeof parsed.path === "string" ? parsed : null;
  } catch {
    return null;
  }
}

/** Factory checkout (the kit's own CLI package): the build hint names the worktree dist. */
export function factoryBuildHint(root: string, worktreePath: string): string | null {
  try {
    const pkg = JSON.parse(
      readFileSync(path.join(root, "packages", "cli", "package.json"), "utf8"),
    ) as { name?: string };
    if (pkg.name !== KIT_CLI_PACKAGE_NAME) return null;
  } catch {
    return null;
  }
  const mainDist = path.join(root, path.dirname(CLI_DIST_ENTRY_REL));
  return `Build inside the worktree (cd ${path.join(worktreePath, "packages", "cli")} && pnpm install && pnpm build); never rebuild ${mainDist}: the factory hooks run from it.`;
}

/**
 * Create `<parent>/<slug>[-n]` on a new branch from `base`. A path that
 * already exists is never reused: one a live process or a live registered
 * owner holds is reported as a collision, any other one is skipped too.
 */
export async function createWorkerWorktree(
  root: string,
  opts: NewWorktreeOptions,
  deps: NewWorktreeDeps,
): Promise<NewWorktreeResult> {
  const git = deps.git ?? gitAt(root);
  const alive = deps.alive ?? processAlive;
  const exists = deps.exists ?? existsSync;
  const slug = worktreeSlug(opts.plan, opts.todo);
  const parent = path.resolve(opts.parent || defaultWorktreeParent(root));
  const collisions: WorktreeCollision[] = [];

  let base = opts.base?.trim() || "";
  if (!base) {
    const staging = await git(["rev-parse", "--verify", "--quiet", "origin/staging^{commit}"]);
    base = staging.code === 0 ? "origin/staging" : "HEAD";
  }
  const baseOk = await git(["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  if (baseOk.code !== 0) {
    return { ok: false, error: `Base ${base} does not name a commit.`, collisions };
  }

  for (let n = 1; n <= MAX_SUFFIX; n++) {
    const suffix = n === 1 ? "" : `-${n}`;
    const target = path.join(parent, `${slug}${suffix}`);
    const branch = opts.branch?.trim() ? `${opts.branch.trim()}${suffix}` : `wt/${slug}${suffix}`;
    if (exists(target)) {
      const pids = await deps.livePids(target);
      const record = await readRecord(worktreeRecordPath(root, target));
      if (pids.length > 0) {
        collisions.push({ path: target, reason: `live process ${pids.join(", ")}` });
      } else if (
        record?.pid &&
        record.path === target &&
        alive({ pid: record.pid, start: record.start })
      ) {
        collisions.push({ path: target, reason: `registered owner pid ${record.pid} is live` });
      } else {
        collisions.push({ path: target, reason: "path exists (never reused)" });
      }
      continue;
    }
    const branchTaken = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    if (branchTaken.code === 0) {
      collisions.push({ path: target, reason: `branch ${branch} exists` });
      continue;
    }
    await mkdir(parent, { recursive: true });
    const added = await git(["worktree", "add", "-b", branch, target, base]);
    if (added.code !== 0) {
      const first = added.stderr.trim().split("\n")[0] ?? "";
      return { ok: false, error: `git worktree add failed: ${first}`, collisions };
    }
    const record: WorktreeRecord = {
      version: 1,
      path: target,
      branch,
      base,
      plan: opts.plan,
      todo: opts.todo ?? null,
      pid: opts.owner?.pid ?? null,
      start: opts.owner?.start ?? null,
      sessionId: opts.owner?.sessionId ?? null,
      createdAt: (deps.now ?? (() => new Date()))().toISOString(),
    };
    const file = worktreeRecordPath(root, target);
    await mkdir(path.dirname(file), { recursive: true });
    await ensurePathIgnored(git, root, `${WORKTREES_RELDIR}/`);
    const tmp = `${file}.${randomUUID()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    await rename(tmp, file);
    return {
      ok: true,
      path: target,
      branch,
      base,
      collisions,
      buildHint: factoryBuildHint(root, target),
    };
  }
  return {
    ok: false,
    error: `No free worktree name for ${slug} after ${MAX_SUFFIX} tries under ${parent}.`,
    collisions,
  };
}
