import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runCommand } from "citty";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTempDirSync } from "../test-support/temp-dir.js";
import { CLI_HELP_GROUPS } from "../welcome/help-groups.js";
import { ownerCommand, readOwnersBlock } from "./owner.js";

const PLAN = "demo-2026-12-24";

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "pipe" });
}

/** A clone of a local bare remote. */
function makeClone(): string {
  const dir = makeTempDirSync("ak-owner-cmd-");
  const bare = path.join(dir, "remote.git");
  const repo = path.join(dir, "repo");
  git(dir, "init", "-q", "--bare", bare);
  git(dir, "clone", "-q", `file://${bare}`, repo);
  return repo;
}

function config(repo: string, planOwner: unknown): void {
  mkdirSync(path.join(repo, ".cursor", "context"), { recursive: true });
  writeFileSync(
    path.join(repo, ".cursor", "context", "config.json"),
    JSON.stringify({ planOwner }),
  );
}

async function owner(...rawArgs: string[]) {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((c) => {
    stdout += String(c);
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((c) => {
    stderr += String(c);
    return true;
  });
  process.exitCode = undefined;
  try {
    await runCommand(ownerCommand, { rawArgs });
    return { stdout, stderr, code: process.exitCode ?? 0 };
  } finally {
    out.mockRestore();
    err.mockRestore();
    process.exitCode = undefined;
  }
}

beforeEach(() => {
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"]) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("CLAUDE_CODE_SESSION_ID", "sess-env");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("agent-kit owner", () => {
  it("is listed in the mission help group", () => {
    expect(CLI_HELP_GROUPS.find((g) => g.id === "mission")?.commands).toContain("owner");
  });

  it("set, status, refusal, release: text and exit codes", async () => {
    const repo = makeClone();
    config(repo, { machineLabel: "desk 1" });
    const cwd = ["--cwd", repo];
    expect(await owner("status", ...cwd)).toMatchObject({
      code: 0,
      stdout: "No plan owner recorded.\n",
    });
    expect(await owner("set", `${PLAN}.plan.md`, "--todo", "p1", ...cwd)).toMatchObject({
      code: 0,
      stdout: `Owner set: ${PLAN} by session sess-env on desk 1, to-do p1, heartbeat 0s ago.\n`,
    });
    const status = await owner("status", PLAN, "--refresh", "--json", ...cwd);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({
      status: "ok",
      remote: "origin",
      plans: [{ plan: PLAN, state: "live", self: true, record: { event: "set" } }],
    });

    // Held by a session of another machine: this machine gets a new id.
    vi.stubEnv("AGENT_KIT_INSTALLS_FILE", path.join(makeTempDirSync("ak-owner-m2-"), "i.json"));
    const held = await owner("set", PLAN, "--session", "sess-2", ...cwd);
    expect(held.code).toBe(1);
    expect(held.stdout).toContain(`Plan held: ${PLAN} by session sess-env on desk 1, to-do p1`);
    expect(held.stdout).toMatch(
      /turns stale at \d{4}-\d\d-\d\dT[\d:.]+Z \(planOwner\.staleAfterHours: 72\)/,
    );
    expect((await owner("release", PLAN, "--session", "sess-2", ...cwd)).code).toBe(1);
  });

  it("status shows the roster for another session of this machine and still calls it live", async () => {
    const repo = makeClone();
    await owner("set", PLAN, "--session", "gone-1", "--cwd", repo);
    const text = (await owner("status", PLAN, "--cwd", repo)).stdout;
    expect(text).toContain(`${PLAN}  live  session gone-1`);
    expect(text).toContain("this clone's roster");
    const json = JSON.parse((await owner("status", PLAN, "--json", "--cwd", repo)).stdout);
    expect(json.plans[0].state).toBe("live");
    expect(["not listed", "unknown"]).toContain(json.plans[0].rosterSession);
    const taken = await owner(
      ...["set", PLAN, "--takeover", "--reason", "looks gone", "--cwd", repo],
    );
    expect(taken.code).toBe(1);
  });

  it("release ends the ownership of the same session", async () => {
    const repo = makeClone();
    await owner("set", PLAN, "--session", "demo:p1", "--cwd", repo);
    expect(await owner("release", PLAN, "--session", "demo:p1", "--cwd", repo)).toMatchObject({
      code: 0,
      stdout: `Released: ${PLAN}\n`,
    });
    expect((await owner("status", PLAN, "--cwd", repo)).stdout).toBe(
      `${PLAN}  free (released 0s ago)\n`,
    );
  });

  it("usage errors exit 2 and write nothing", async () => {
    const repo = makeClone();
    const cwd = ["--cwd", repo];
    for (const args of [
      ["set", ...cwd],
      ["set", "a..b", ...cwd],
      ["set", PLAN, "--takeover", ...cwd],
      ["set", PLAN, "--reason", "why", ...cwd],
      ["set", PLAN, "--session", "a/b", ...cwd],
      ["set", PLAN, "--label", "me@host", ...cwd],
      ["set", PLAN, "--cwd", makeTempDirSync("ak-owner-nogit-")],
    ]) {
      expect((await owner(...args)).code, args.join(" ")).toBe(2);
    }
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", undefined);
    vi.stubEnv("AGENT_KIT_QUEUE_LEASE_SESSION", undefined);
    vi.stubEnv("MISSIONKIT_QUEUE_LEASE_SESSION", undefined);
    expect((await owner("set", PLAN, ...cwd)).stderr).toContain("No session id");
    expect((await owner("status", ...cwd)).stdout).toBe("No plan owner recorded.\n");
  });

  it("no remote is disabled with exit 0; an unreachable one is undecided with exit 3", async () => {
    const alone = makeTempDirSync("ak-owner-alone-");
    git(alone, "init", "-q");
    for (const args of [["set", PLAN], ["release", PLAN], ["status"]]) {
      expect(await owner(...args, "--cwd", alone)).toMatchObject({
        code: 0,
        stdout: "disabled (no remote)\n",
      });
    }
    const repo = makeClone();
    git(repo, "remote", "set-url", "origin", "file:///nonexistent/ak-owner.git");
    for (const args of [["set", PLAN], ["release", PLAN], ["status"]]) {
      const result = await owner(...args, "--json", "--cwd", repo);
      expect(result.code).toBe(3);
      expect(JSON.parse(result.stdout)).toMatchObject({ status: "undecided" });
    }
  });

  it("--if-enabled without a planOwner block never contacts the remote", async () => {
    const repo = makeClone();
    git(repo, "remote", "set-url", "origin", "file:///nonexistent/remote.git");
    const trace = path.join(makeTempDirSync("ak-owner-trace-"), "trace");
    vi.stubEnv("GIT_TRACE", trace);
    const calls: string[][] = [
      ["set", PLAN, "--todo", "p1"],
      ["release", PLAN],
      ["status", PLAN, "--refresh"],
    ];
    for (const args of calls) {
      expect(await owner(...args, "--if-enabled", "--cwd", repo)).toEqual({
        code: 0,
        stdout: "disabled (planOwner not configured)\n",
        stderr: "",
      });
    }
    expect(await readOwnersBlock(repo)).toMatchObject({
      status: "disabled",
      reason: "planOwner not configured",
    });
    const ran = readFileSync(trace, "utf8");
    expect(ran).toContain("rev-parse");
    expect(ran).not.toMatch(/ls-remote|fetch|push|commit-tree/);

    // With the block the same calls do reach for the remote, and fail closed.
    config(repo, {});
    expect((await owner("set", PLAN, "--if-enabled", "--cwd", repo)).code).toBe(3);
    expect(await readOwnersBlock(repo)).toMatchObject({ status: "unreadable" });
  });

  it("--if-enabled outside a repository does nothing", async () => {
    const dir = makeTempDirSync("ak-owner-norepo-");
    expect(await owner("release", PLAN, "--if-enabled", "--cwd", dir)).toMatchObject({ code: 0 });
  });

  it("a linked worktree reads the config of the main checkout", async () => {
    const repo = makeClone();
    git(
      repo,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "x",
    );
    config(repo, { machineLabel: "from main" });
    const linked = path.join(path.dirname(repo), "linked");
    git(repo, "worktree", "add", "-q", "--detach", linked);
    expect((await owner("set", PLAN, "--cwd", linked)).stdout).toContain("on from main,");
  });
});
