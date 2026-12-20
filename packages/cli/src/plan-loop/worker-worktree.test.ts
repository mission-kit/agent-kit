import { execFileSync } from "node:child_process";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KIT_CLI_PACKAGE_NAME } from "../lifecycle/cli-dist-stamp.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import {
  createWorkerWorktree,
  defaultWorktreeParent,
  worktreeRecordPath,
  worktreeSlug,
} from "./worker-worktree.js";

let tmp: string;
let root: string;
let parent: string;

function git(args: string[], cwd = root): string {
  return execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
  });
}

beforeEach(async () => {
  tmp = await realpath(await makeTempDir("ak-wt-"));
  root = path.join(tmp, "repo");
  parent = path.join(tmp, "wts");
  await mkdir(root);
  git(["init", "-q", "-b", "main"]);
  await writeFile(path.join(root, "a.txt"), "a\n");
  git(["add", "a.txt"]);
  git(["commit", "-q", "-m", "init"]);
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const owner = { pid: process.pid, start: null, sessionId: "sess-w" };
const noLive = { livePids: async () => [] as number[] };

describe("worktreeSlug", () => {
  it("names the worktree after the plan basename and the to-do", () => {
    expect(worktreeSlug(".cursor/plans/parallel-sessions-2026-11-30.plan.md", "i4-worktree")).toBe(
      "parallel-sessions-2026-11-30-i4-worktree",
    );
    expect(worktreeSlug("my plan!", null)).toBe("my-plan");
    expect(() => worktreeSlug("  ", null)).toThrow(/plan id/);
  });

  it("defaults the parent beside the main checkout", () => {
    expect(defaultWorktreeParent("/home/op/agent-kit-dev")).toBe(
      "/home/op/agent-kit-dev-worktrees",
    );
  });
});

describe("createWorkerWorktree", () => {
  it("creates <parent>/<slug> on wt/<slug> from HEAD and registers the owner", async () => {
    const res = await createWorkerWorktree(
      root,
      { plan: "p.plan.md", todo: "t1", parent, owner },
      noLive,
    );
    expect(res).toMatchObject({
      ok: true,
      path: path.join(parent, "p-t1"),
      branch: "wt/p-t1",
      base: "HEAD",
      collisions: [],
      buildHint: null,
    });
    expect(git(["rev-parse", "--abbrev-ref", "HEAD"], path.join(parent, "p-t1")).trim()).toBe(
      "wt/p-t1",
    );
    const record = JSON.parse(
      await readFile(worktreeRecordPath(root, path.join(parent, "p-t1")), "utf8"),
    );
    expect(record).toMatchObject({
      plan: "p.plan.md",
      todo: "t1",
      pid: process.pid,
      sessionId: "sess-w",
    });
  });

  it("never reuses a path: a live process is named and the next suffix is used", async () => {
    const first = path.join(parent, "p-t1");
    await mkdir(first, { recursive: true });
    const res = await createWorkerWorktree(
      root,
      { plan: "p", todo: "t1", parent, owner },
      { livePids: async (dir) => (dir === first ? [4242] : []) },
    );
    expect(res).toMatchObject({
      ok: true,
      path: path.join(parent, "p-t1-2"),
      branch: "wt/p-t1-2",
      collisions: [{ path: first, reason: "live process 4242" }],
    });
  });

  it("names a live registered owner and skips a taken branch", async () => {
    const a = await createWorkerWorktree(root, { plan: "p", todo: "t1", parent, owner }, noLive);
    expect(a.ok).toBe(true);
    git(["branch", "wt/p-t1-2"]);
    const b = await createWorkerWorktree(root, { plan: "p", todo: "t1", parent, owner }, noLive);
    expect(b).toMatchObject({
      ok: true,
      path: path.join(parent, "p-t1-3"),
      collisions: [
        { path: path.join(parent, "p-t1"), reason: `registered owner pid ${process.pid} is live` },
        { path: path.join(parent, "p-t1-2"), reason: "branch wt/p-t1-2 exists" },
      ],
    });
  });

  it("refuses an unknown base", async () => {
    const res = await createWorkerWorktree(
      root,
      { plan: "p", parent, owner: null, base: "origin/nope" },
      noLive,
    );
    expect(res).toMatchObject({ ok: false, error: "Base origin/nope does not name a commit." });
  });

  it("prints the build hint in the kit factory checkout", async () => {
    await mkdir(path.join(root, "packages", "cli"), { recursive: true });
    await writeFile(
      path.join(root, "packages", "cli", "package.json"),
      JSON.stringify({ name: KIT_CLI_PACKAGE_NAME }),
    );
    const res = await createWorkerWorktree(root, { plan: "p", parent, owner: null }, noLive);
    expect(res.ok && res.buildHint).toContain(
      `never rebuild ${path.join(root, "packages", "cli", "dist")}`,
    );
  });
});
