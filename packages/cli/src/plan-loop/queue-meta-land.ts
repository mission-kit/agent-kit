/**
 * Land run-plan-all queue meta (queue write, stop record) in a consumer whose
 * HANDOFF is versioned, through a temporary worktree like `--land-on-gate`:
 * the root checkout's branch and working tree are never switched or touched
 * (ADR 2026-12-19_headless-worker-backend-inheritance.md point 6).
 *
 * The files are copied from the root checkout into a detached worktree on
 * `origin/<base>`, committed there on `queue-meta/<UTC stamp>`, pushed (never
 * forced) and offered as a PR/MR when gh/glab is authenticated. A path that
 * the base does not track (a gitignored HANDOFF, as in the factory) is
 * skipped: there is nothing to version.
 */
import { copyFile, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { findOnPath } from "../utils/find-on-path.js";
import { HANDOFF_REL } from "../utils/kit-paths.js";
import {
  defaultExec,
  type ExecFn,
  FALLBACK_GIT_IDENTITY,
  gateExitStamp,
  isOutside,
  isSafeBaseRef,
  openReview,
} from "./gate-exit.js";

export const QUEUE_META_DEFAULT_PATHS = [HANDOFF_REL] as const;
export const QUEUE_META_DEFAULT_SUBJECT = "docs(handoff): record the run-plan-all queue state";
const QUEUE_META_BRANCH_PREFIX = "queue-meta/";

export interface LandQueueMetaOptions {
  root: string;
  /** Repository-relative files to land (default: `.cursor/HANDOFF.md`). */
  paths?: readonly string[];
  /** Base branch for the worktree and the PR/MR (default `staging`). */
  base?: string;
  /** Commit subject (Conventional Commits; default {@link QUEUE_META_DEFAULT_SUBJECT}). */
  subject?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  exec?: ExecFn;
  which?: (bin: string) => Promise<string | null>;
  /** Parent of the temporary worktree directory (default: the OS temp dir). */
  tmpRoot?: string;
  log?: (line: string) => void;
}

export interface LandQueueMetaResult {
  /** `landed`: committed (pushed when an origin exists); `nothing`: no tracked change; `failed`. */
  status: "landed" | "nothing" | "failed";
  branch: string | null;
  pushed: boolean;
  url: string | null;
  /** Paths committed. */
  landed: string[];
  /** Paths skipped because the base does not track them. */
  untracked: string[];
}

/** A repository-relative path that stays inside the repository (no option-like or absolute paths). */
export function isSafeMetaPath(p: string): boolean {
  if (!p || p.startsWith("-") || path.isAbsolute(p)) return false;
  const norm = path.posix.normalize(p.replace(/\\/g, "/"));
  return !norm.startsWith("../") && norm !== ".." && norm !== ".";
}

export async function landQueueMeta(opts: LandQueueMetaOptions): Promise<LandQueueMetaResult> {
  const env = opts.env ?? process.env;
  const exec = opts.exec ?? defaultExec;
  const which = opts.which ?? ((bin: string) => findOnPath(bin, { env }));
  const log = (line: string) => opts.log?.(`queue land-meta: ${line}`);
  const git = (args: readonly string[], cwd: string) => exec("git", args, { cwd, env });
  const result: LandQueueMetaResult = {
    status: "failed",
    branch: null,
    pushed: false,
    url: null,
    landed: [],
    untracked: [],
  };
  const paths = [...(opts.paths?.length ? opts.paths : QUEUE_META_DEFAULT_PATHS)];
  const bad = paths.filter((p) => !isSafeMetaPath(p));
  if (bad.length) {
    log(`refusing unsafe path(s): ${bad.join(", ")}`);
    return result;
  }
  const base = opts.base ?? "staging";
  if (!isSafeBaseRef(base)) {
    log(`refusing unsafe base ${base}`);
    return result;
  }

  const top = await git(["rev-parse", "--show-toplevel"], opts.root);
  if (top.code !== 0) {
    log("not a git repository");
    return result;
  }
  const repo = top.stdout.trim();
  for (const p of paths) {
    const exists = await stat(path.join(repo, p)).then(
      (s) => s.isFile(),
      () => false,
    );
    if (!exists) {
      log(`${p} not found in the root checkout`);
      return result;
    }
  }

  const origin = await git(["remote", "get-url", "origin"], repo);
  const hasOrigin = origin.code === 0 && origin.stdout.trim().length > 0;
  let startRef: string | null = null;
  if (hasOrigin) {
    const fetched = await git(["fetch", "--quiet", "origin", base], repo);
    if (fetched.code !== 0)
      log(`fetch origin ${base} failed: ${fetched.stderr.trim().split("\n")[0] ?? ""}`);
    const verify = await git(
      ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}^{commit}`],
      repo,
    );
    if (verify.code === 0) startRef = `refs/remotes/origin/${base}`;
  } else {
    log("no `origin` remote: the branch stays local, nothing is pushed");
    const local = await git(
      ["rev-parse", "--verify", "--quiet", `refs/heads/${base}^{commit}`],
      repo,
    );
    if (local.code === 0) startRef = `refs/heads/${base}`;
  }
  if (!startRef) {
    log(`no ${hasOrigin ? `origin/${base}` : base} to branch from; nothing landed`);
    return result;
  }

  const branch = `${QUEUE_META_BRANCH_PREFIX}${gateExitStamp(opts.now ?? new Date())}`;
  let tmp: string | null = null;
  let wt: string | null = null;
  try {
    tmp = await mkdtemp(path.join(opts.tmpRoot ?? tmpdir(), "agent-kit-queue-meta-"));
    if (!isOutside(repo, tmp)) {
      log("temporary directory resolves inside the repository; refusing to land there");
      return result;
    }
    wt = path.join(tmp, "wt");
    const added = await git(["worktree", "add", "--detach", "--quiet", wt, startRef], repo);
    if (added.code !== 0) {
      wt = null;
      log(`worktree add failed: ${added.stderr.trim().split("\n")[0] ?? ""}`);
      return result;
    }
    const tracked: string[] = [];
    for (const p of paths) {
      const known = await git(["ls-files", "--error-unmatch", "--", p], wt);
      if (known.code !== 0) {
        result.untracked.push(p);
        log(`${p} is not tracked on ${base}; skipped (gitignored meta stays local)`);
        continue;
      }
      await mkdir(path.dirname(path.join(wt, p)), { recursive: true });
      await copyFile(path.join(repo, p), path.join(wt, p));
      tracked.push(p);
    }
    if (tracked.length === 0) {
      result.status = "nothing";
      return result;
    }
    const add = await git(["add", "--", ...tracked], wt);
    if (add.code !== 0) {
      log(`git add failed: ${add.stderr.trim().split("\n")[0] ?? ""}`);
      return result;
    }
    const staged = await git(["diff", "--cached", "--quiet"], wt);
    if (staged.code === 0) {
      log(`no change against ${base}; nothing to land`);
      result.status = "nothing";
      return result;
    }
    const email = await git(["config", "user.email"], wt);
    const identity = email.code === 0 && email.stdout.trim() ? [] : FALLBACK_GIT_IDENTITY;
    const subject = opts.subject?.trim() || QUEUE_META_DEFAULT_SUBJECT;
    const commit = await git([...identity, "commit", "--quiet", "-m", subject], wt);
    if (commit.code !== 0) {
      log(`commit failed: ${commit.stderr.trim().split("\n")[0] ?? ""}`);
      return result;
    }
    result.landed = tracked;
    result.status = "landed";
    if (hasOrigin) {
      const push = await git(["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`], wt);
      if (push.code === 0) {
        result.pushed = true;
        result.branch = branch;
        log(`pushed ${branch}`);
      } else {
        log(`push failed: ${push.stderr.trim().split("\n")[0] ?? ""}`);
      }
    }
    if (!result.pushed) {
      // Keep the commit reachable from a local branch ref (root tree untouched).
      const keep = await git(["branch", branch, "HEAD"], wt);
      if (keep.code === 0) {
        result.branch = branch;
        if (hasOrigin)
          log(`branch ${branch} kept locally; push it with: git push origin ${branch}`);
      }
    }
    if (result.pushed) {
      result.url = await openReview({
        branch,
        base,
        title: subject,
        body: `Queue meta (${tracked.join(", ")}) landed from a temporary worktree by \`agent-kit queue land-meta\`; the root checkout was not switched.`,
        cwd: wt,
        tmp,
        originUrl: origin.stdout.trim(),
        exec,
        which,
        env,
        log,
      });
    }
    return result;
  } catch (err) {
    log(`landing failed: ${String(err)}`);
    result.status = "failed";
    return result;
  } finally {
    if (wt) await git(["worktree", "remove", "--force", wt], repo);
    if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    await git(["worktree", "prune"], repo);
  }
}
