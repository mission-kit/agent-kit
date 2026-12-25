import { chmod, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import {
  assessBranchProtection,
  branchProtectionWarningLines,
  type RunTool,
} from "./branch-protection.js";

interface Branch {
  protected?: string;
  rules?: string;
}

/** Answers like `gh api -q`; a missing answer is a failed call (404, 403, offline). */
function fake(
  branches: Record<string, Branch>,
  opts: { origin?: string; defaultBranch?: string } = {},
) {
  const calls: string[][] = [];
  const run: RunTool = async (command, args) => {
    calls.push([command, ...args]);
    if (command === "git") return `${opts.origin ?? "git@github.com:o/r.git"}\n`;
    const route = args.find((a) => a.startsWith("repos/")) ?? "";
    if (route === "repos/o/r") return `${opts.defaultBranch ?? "main"}\n`;
    const match = /^repos\/o\/r\/(rules\/)?branches\/(.+)$/.exec(route);
    const branch = branches[decodeURIComponent(match?.[2] ?? "")];
    const answer = match?.[1] ? branch?.rules : branch?.protected;
    if (answer === undefined) throw new Error("HTTP 404");
    return `${answer}\n`;
  };
  return { run, calls };
}

const NONE: Branch = { protected: "false", rules: "0" };

describe("assessBranchProtection", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each<[string, Branch, string]>([
    ["classic protection", { protected: "true", rules: "0" }, "protected"],
    ["a ruleset", { protected: "false", rules: "3" }, "protected"],
    ["neither", NONE, "unprotected"],
    ["rules not readable", { protected: "false" }, "unknown"],
    ["branch not readable", { rules: "0" }, "unknown"],
    ["an answer of another shape", { protected: "null", rules: "0" }, "unknown"],
    ["nothing readable", {}, "unknown"],
  ])("%s", async (_name, main, status) => {
    const report = await assessBranchProtection("/x", fake({ main }).run);
    expect(report).toEqual({ status, unprotected: status === "unprotected" ? ["main"] : [] });
  });

  it("checks main as well when the default branch is another one", async () => {
    const both = fake(
      { "release/next": { protected: "true", rules: "0" }, main: NONE },
      { defaultBranch: "release/next" },
    );
    expect(await assessBranchProtection("/x", both.run)).toEqual({
      status: "unprotected",
      unprotected: ["main"],
    });
    const noMain = fake({ trunk: { protected: "true", rules: "0" } }, { defaultBranch: "trunk" });
    expect((await assessBranchProtection("/x", noMain.run)).status).toBe("protected");
  });

  it("asks nothing when origin is not on github.com", async () => {
    for (const origin of ["git@gitlab.com:o/r.git", "https://github.example.com/o/r.git", ""]) {
      const { run, calls } = fake({ main: NONE }, { origin });
      expect((await assessBranchProtection("/x", run)).status, origin).toBe("unknown");
      expect(calls.filter(([command]) => command === "gh")).toEqual([]);
    }
  });

  it("only reads", async () => {
    const { run, calls } = fake({ main: NONE });
    await assessBranchProtection("/x", run);
    for (const call of calls) {
      expect(call.join(" ")).not.toMatch(/ (-X|--method|-f|-F|--field|--raw-field|--input)\b/);
    }
  });

  it("is unknown when neither git nor gh is on PATH", async () => {
    const empty = await makeTempDir("agent-kit-no-tools-");
    vi.stubEnv("PATH", empty);
    expect((await assessBranchProtection(empty)).status).toBe("unknown");
  });

  it.skipIf(process.platform === "win32")("runs the git and gh on PATH", async () => {
    const bin = await makeTempDir("agent-kit-fake-tools-");
    const scripts = {
      git: "echo https://github.com/o/r.git",
      gh: 'case "$*" in *default_branch) echo main ;; *length) echo 0 ;; *) echo false ;; esac',
    };
    for (const [name, body] of Object.entries(scripts)) {
      await writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`);
      await chmod(path.join(bin, name), 0o755);
    }
    vi.stubEnv("PATH", bin);
    expect(await assessBranchProtection(bin)).toEqual({
      status: "unprotected",
      unprotected: ["main"],
    });
  });
});

describe("branchProtectionWarningLines", () => {
  it("names the branches, and is empty for any other answer", () => {
    const lines = branchProtectionWarningLines({
      status: "unprotected",
      unprotected: ["trunk", "main"],
    });
    expect(lines[0]).toMatch(/^branch protection: WARN .*`trunk` and `main`/);
    expect(branchProtectionWarningLines({ status: "protected", unprotected: [] })).toEqual([]);
    expect(branchProtectionWarningLines({ status: "unknown", unprotected: [] })).toEqual([]);
    expect(branchProtectionWarningLines(undefined)).toEqual([]);
  });
});
