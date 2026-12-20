import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import { isSafeMetaPath, landQueueMeta } from "./queue-meta-land.js";

/** Git isolated from the host's global/system config. */
const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

/** A bare `origin` with `staging` tracking `.cursor/HANDOFF.md`, and a clone on a feature branch. */
async function consumer(opts: { trackHandoff?: boolean } = {}) {
  const dir = await makeTempDir("agent-kit-queue-meta-test-");
  const bare = path.join(dir, "origin.git");
  const root = path.join(dir, "root");
  await mkdir(path.join(root, ".cursor"), { recursive: true });
  git(root, "init", "-q", "-b", "staging");
  git(root, "config", "user.email", "queue-meta-test@example.com");
  git(root, "config", "user.name", "Queue Meta Test");
  await writeFile(path.join(root, "README.md"), "fixture\n");
  await writeFile(path.join(root, ".cursor", "HANDOFF.md"), "- **Queue cursor:** 0\n");
  if (opts.trackHandoff === false) {
    await writeFile(path.join(root, ".gitignore"), ".cursor/HANDOFF.md\n");
    git(root, "add", "README.md", ".gitignore");
  } else {
    git(root, "add", "README.md", ".cursor/HANDOFF.md");
  }
  git(root, "commit", "-q", "-m", "init");
  git(dir, "init", "-q", "--bare", bare);
  git(root, "remote", "add", "origin", bare);
  git(root, "push", "-q", "origin", "staging");
  // The operator's checkout sits on its own branch with unrelated dirt.
  git(root, "checkout", "-q", "-b", "feature/x");
  await writeFile(path.join(root, "README.md"), "fixture, edited by the operator\n");
  await writeFile(path.join(root, ".cursor", "HANDOFF.md"), "- **Queue cursor:** 1\n");
  return { bare, root };
}

const noForge = async () => null;

describe("landQueueMeta (ADR 2026-12-19 worker inheritance point 6)", () => {
  it("commits the versioned HANDOFF from a temporary worktree and pushes queue-meta/<stamp>; the root checkout keeps its branch and dirt", async () => {
    const { bare, root } = await consumer();
    const statusBefore = git(root, "status", "--porcelain");
    const logs: string[] = [];
    const r = await landQueueMeta({
      root,
      env: GIT_ENV,
      which: noForge,
      now: new Date("2026-12-19T20:00:00Z"),
      log: (l) => logs.push(l),
    });
    expect(r).toMatchObject({
      status: "landed",
      pushed: true,
      branch: "queue-meta/20261219T200000Z",
      landed: [".cursor/HANDOFF.md"],
    });
    expect(git(root, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature/x");
    expect(git(root, "status", "--porcelain")).toBe(statusBefore);
    expect(git(bare, "show", "queue-meta/20261219T200000Z:.cursor/HANDOFF.md")).toBe(
      "- **Queue cursor:** 1",
    );
    expect(git(bare, "log", "-1", "--format=%s", "queue-meta/20261219T200000Z")).toBe(
      "docs(handoff): record the run-plan-all queue state",
    );
    // README dirt never rides along.
    expect(git(bare, "show", "queue-meta/20261219T200000Z:README.md")).toBe("fixture");
    expect(git(root, "worktree", "list").split("\n")).toHaveLength(1);
    expect(logs.join("\n")).toMatch(/no authenticated gh\/glab/);
  });

  it("a HANDOFF the base does not track is skipped: nothing to land, nothing pushed", async () => {
    const { bare, root } = await consumer({ trackHandoff: false });
    const r = await landQueueMeta({ root, env: GIT_ENV, which: noForge });
    expect(r).toMatchObject({
      status: "nothing",
      pushed: false,
      untracked: [".cursor/HANDOFF.md"],
    });
    expect(git(bare, "branch", "--list", "queue-meta/*")).toBe("");
  });

  it("no change against the base is nothing to land", async () => {
    const { root } = await consumer();
    await writeFile(path.join(root, ".cursor", "HANDOFF.md"), "- **Queue cursor:** 0\n");
    const r = await landQueueMeta({ root, env: GIT_ENV, which: noForge });
    expect(r.status).toBe("nothing");
  });

  it("refuses option-like, absolute or escaping paths", async () => {
    expect(isSafeMetaPath(".cursor/HANDOFF.md")).toBe(true);
    for (const p of ["-x", "/etc/passwd", "../x", "a/../../x", "."]) {
      expect(isSafeMetaPath(p)).toBe(false);
    }
    const { root } = await consumer();
    const r = await landQueueMeta({ root, env: GIT_ENV, which: noForge, paths: ["../x"] });
    expect(r.status).toBe("failed");
  });
});
