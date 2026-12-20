import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { formatPromoteMergeWaitResult } from "../plan-loop/promote-merge-wait.js";
import {
  findPromoteMergeMethodRisk,
  formatRulesetPreflight,
} from "../plan-loop/promote-ruleset-preflight.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { CLI_HELP_GROUPS } from "../welcome/help-groups.js";
import {
  type GhRunner,
  promoteCommand,
  promotePrViewArgs,
  promoteWaitExitCode,
  runPromoteRules,
  runPromoteRulesPrChecks,
  runPromoteWait,
} from "./promote.js";

const OPEN = JSON.stringify({
  state: "OPEN",
  mergedAt: null,
  mergeCommit: null,
  mergeStateStatus: "CLEAN",
  url: "https://github.com/o/r/pull/7",
});
const MERGED = JSON.stringify({
  state: "MERGED",
  mergedAt: "2026-11-07T12:00:00Z",
  mergeCommit: { oid: "abc1234" },
  mergeStateStatus: "UNKNOWN",
  url: "https://github.com/o/r/pull/7",
  headRefOid: "head567",
});
const COMPARE_OK = JSON.stringify({ status: "behind", ahead_by: 0 });
const COMPARE_SQUASH = JSON.stringify({ status: "diverged", ahead_by: 3 });

/** Fake gh: `pr view` answers come from `views` in order (last one repeats); `api .../compare/...` answers `compare`. */
function fakeGh(views: string[], compare: string | Error): ReturnType<typeof vi.fn<GhRunner>> {
  let i = 0;
  return vi.fn<GhRunner>(async (args) => {
    if (args[0] === "api" && String(args[1]).includes("/compare/")) {
      if (compare instanceof Error) throw compare;
      return compare;
    }
    const v = views[Math.min(i, views.length - 1)] ?? OPEN;
    i += 1;
    return v;
  });
}

async function tmpWorkspace(config?: Record<string, unknown>): Promise<string> {
  const dir = await makeTempDir("promote-wait-");
  if (config) {
    await mkdir(path.join(dir, ".cursor", "context"), { recursive: true });
    await writeFile(path.join(dir, ".cursor", "context", "config.json"), JSON.stringify(config));
  }
  return dir;
}

describe("agent-kit promote wait", () => {
  it("is listed in root help and exposes the wait subcommand", () => {
    expect(CLI_HELP_GROUPS.flatMap((g) => g.commands)).toContain("promote");
    expect(Object.keys(promoteCommand.subCommands ?? {})).toEqual(["wait", "rules"]);
  });

  it("reads the PR with gh pr view --json, optionally on another repo", () => {
    expect(promotePrViewArgs(7)).toEqual([
      "pr",
      "view",
      "7",
      "--json",
      "state,mergedAt,mergeCommit,mergeStateStatus,url,headRefOid,baseRefName",
    ]);
    expect(promotePrViewArgs(7, "o/r").slice(-2)).toEqual(["--repo", "o/r"]);
  });

  it("uses the config cap and exits 3 with the Ask when the PR stays open", async () => {
    const cwd = await tmpWorkspace({ promoteMergeWaitMs: 60_000 });
    const runGh = vi.fn<GhRunner>().mockResolvedValue(OPEN);
    const { result, capMs } = await runPromoteWait({ pr: 7, cwd, runGh, sleep: async () => {} });
    expect(capMs).toBe(60_000);
    expect(result.outcome).toBe("timeout");
    expect(promoteWaitExitCode(result)).toBe(3);
    for (const call of runGh.mock.calls) expect(call[0].slice(0, 2)).toEqual(["pr", "view"]);
  });

  it("defaults the cap to 60 minutes when config.json is missing, and exits 0 on a merge commit promote", async () => {
    const cwd = await tmpWorkspace();
    const runGh = fakeGh([OPEN, MERGED], COMPARE_OK);
    const { result, capMs } = await runPromoteWait({ pr: 7, cwd, runGh, sleep: async () => {} });
    expect(capMs).toBe(60 * 60 * 1000);
    expect(result.outcome).toBe("merged");
    expect(result.outcome === "merged" && result.ancestry?.status).toBe("ok");
    expect(runGh).toHaveBeenCalledWith(
      [
        "api",
        "repos/{owner}/{repo}/compare/abc1234...head567",
        "--jq",
        "{status: .status, ahead_by: .ahead_by}",
      ],
      { cwd },
    );
    expect(promoteWaitExitCode(result)).toBe(0);
  });

  it("exits 4 when the promote was squash- or rebase-merged (head not in main's history)", async () => {
    const cwd = await tmpWorkspace();
    const runGh = fakeGh([MERGED], COMPARE_SQUASH);
    const { result } = await runPromoteWait({ pr: 7, cwd, runGh, sleep: async () => {} });
    expect(result.outcome).toBe("merged");
    expect(result.outcome === "merged" && result.ancestry).toEqual({
      status: "squash_or_rebase",
      head: "head567",
      mergeCommit: "abc1234",
      aheadBy: 3,
    });
    expect(promoteWaitExitCode(result)).toBe(4);
  });

  it("exits 4 for a rebase promote (rebased copies, head diverged from main)", async () => {
    const cwd = await tmpWorkspace();
    const runGh = fakeGh([MERGED], JSON.stringify({ status: "diverged", ahead_by: 5 }));
    const { result } = await runPromoteWait({ pr: 7, cwd, runGh, sleep: async () => {} });
    expect(result.outcome === "merged" && result.ancestry?.status).toBe("squash_or_rebase");
    expect(promoteWaitExitCode(result)).toBe(4);
  });

  it("checks ancestry on the --repo it was given", async () => {
    const cwd = await tmpWorkspace();
    const runGh = fakeGh([MERGED], COMPARE_OK);
    await runPromoteWait({ pr: 7, cwd, repo: "o/r", runGh, sleep: async () => {} });
    expect(runGh.mock.calls.map((c) => c[0][1])).toContain("repos/o/r/compare/abc1234...head567");
  });

  it("exits 0 with an unknown ancestry when the compare read fails (step 10 stays the gate)", async () => {
    const cwd = await tmpWorkspace();
    const runGh = fakeGh([MERGED], new Error("HTTP 502"));
    const { result } = await runPromoteWait({ pr: 7, cwd, runGh, sleep: async () => {} });
    expect(result.outcome === "merged" && result.ancestry).toEqual({
      status: "unknown",
      note: "HTTP 502",
    });
    expect(promoteWaitExitCode(result)).toBe(0);
  });

  it("exits 1 for a PR closed without a merge", async () => {
    const cwd = await tmpWorkspace();
    const runGh = vi.fn<GhRunner>().mockResolvedValue(OPEN.replace('"OPEN"', '"CLOSED"'));
    const { result } = await runPromoteWait({ pr: 7, cwd, runGh, sleep: async () => {} });
    expect(promoteWaitExitCode(result)).toBe(1);
  });
});

const BLOCKED = (head = "h1") =>
  JSON.stringify({
    state: "OPEN",
    mergedAt: null,
    mergeCommit: null,
    mergeStateStatus: "BLOCKED",
    url: "https://github.com/o/r/pull/7",
    headRefOid: head,
    baseRefName: "main",
  });
const MAIN_RULES = JSON.stringify([
  {
    type: "required_status_checks",
    ruleset_id: 28432590,
    parameters: {
      required_status_checks: [{ context: "build" }, { context: "signature-scan" }],
      strict_required_status_checks_policy: true,
    },
  },
]);
const runLine = (name: string, status: string, conclusion: string | null) =>
  JSON.stringify({ name, status, conclusion, app_id: 15368 });
const BUILD_GREEN = runLine("build", "completed", "success");

/**
 * Fake gh for the required-check path: `pr view` answers from `views` (last
 * repeats), rules from `rules`, check runs from `runs` (per head), statuses empty.
 */
function fakeChecksGh(opts: {
  views: string[];
  rules?: string | Error;
  runs: (head: string) => string;
}): ReturnType<typeof vi.fn<GhRunner>> {
  let i = 0;
  return vi.fn<GhRunner>(async (args) => {
    const target = String(args[args[1] === "--paginate" ? 2 : 1]);
    if (args[0] === "api" && target.includes("/rules/branches/")) {
      if (opts.rules instanceof Error) throw opts.rules;
      return opts.rules ?? MAIN_RULES;
    }
    if (args[0] === "api" && target.includes("/check-runs")) {
      return opts.runs(target.split("/commits/")[1]?.split("/")[0] ?? "");
    }
    if (args[0] === "api" && target.includes("/status")) return "";
    const v = opts.views[Math.min(i, opts.views.length - 1)] ?? BLOCKED();
    i += 1;
    return v;
  });
}

describe("agent-kit promote wait: required checks (ADR 2026-12-19_promote-wait-required-check-gap)", () => {
  it("exits 5 when a required check never reports on the head while BLOCKED past the grace window", async () => {
    const cwd = await tmpWorkspace();
    const runGh = fakeChecksGh({ views: [BLOCKED()], runs: () => BUILD_GREEN });
    const { result } = await runPromoteWait({
      pr: 7,
      cwd,
      runGh,
      capMs: 60 * 60_000,
      sleep: async () => {},
    });
    expect(result.outcome).toBe("required_check_missing");
    expect(promoteWaitExitCode(result)).toBe(5);
    if (result.outcome !== "required_check_missing") throw new Error("unreachable");
    expect(result.waitedMs).toBeGreaterThanOrEqual(10 * 60_000);
    expect(result.waitedMs).toBeLessThan(60 * 60_000);
    expect(result.requiredChecks.checks.map((c) => [c.context, c.verdict])).toEqual([
      ["build", "passed"],
      ["signature-scan", "missing"],
    ]);
    const text = formatPromoteMergeWaitResult(7, result);
    expect(text).toContain("`signature-scan`: missing for");
    expect(text).toContain("no integration_id");
    expect(text).toContain("`edited` event");
    expect(text).toContain("Never close and reopen");
    expect(text).toContain("deferred-operator");
    // Rules are read once, on the base the PR names.
    const ruleReads = runGh.mock.calls.filter((c) => String(c[0][1]).includes("/rules/branches/"));
    expect(ruleReads).toHaveLength(1);
    expect(ruleReads[0]?.[0][1]).toBe("repos/{owner}/{repo}/rules/branches/main");
  });

  it("a missing check shorter than the grace window ends at the cap (exit 3), named as not started yet", async () => {
    const cwd = await tmpWorkspace();
    const runGh = fakeChecksGh({ views: [BLOCKED()], runs: () => BUILD_GREEN });
    const { result } = await runPromoteWait({
      pr: 7,
      cwd,
      runGh,
      capMs: 5 * 60_000,
      sleep: async () => {},
    });
    expect(promoteWaitExitCode(result)).toBe(3);
    expect(formatPromoteMergeWaitResult(7, result)).toContain(
      "no run yet on head h1, below the 10 min grace window: `signature-scan`",
    );
  });

  it("a failed required check is named as failed and never ends the wait early (exit 3)", async () => {
    const cwd = await tmpWorkspace();
    const runGh = fakeChecksGh({
      views: [BLOCKED()],
      runs: () => [BUILD_GREEN, runLine("signature-scan", "completed", "failure")].join("\n"),
    });
    const { result } = await runPromoteWait({ pr: 7, cwd, runGh, sleep: async () => {} });
    expect(result.outcome).toBe("timeout");
    expect(promoteWaitExitCode(result)).toBe(3);
    expect(formatPromoteMergeWaitResult(7, result)).toContain(
      "Required check(s) failed on head h1: `signature-scan`",
    );
  });

  it("all green and CLEAN: no check reads, exit 3 at the cap, waiting on the operator merge", async () => {
    const cwd = await tmpWorkspace();
    const runGh = fakeChecksGh({ views: [OPEN], runs: () => BUILD_GREEN });
    const { result } = await runPromoteWait({
      pr: 7,
      cwd,
      runGh,
      capMs: 60_000,
      sleep: async () => {},
    });
    expect(promoteWaitExitCode(result)).toBe(3);
    expect(runGh.mock.calls.every((c) => c[0][0] === "pr")).toBe(true);
    expect(formatPromoteMergeWaitResult(7, result)).toContain("Waiting on the operator merge.");
  });

  it("an unreadable ruleset never yields exit 5: plain wait, one note", async () => {
    const cwd = await tmpWorkspace();
    const runGh = fakeChecksGh({
      views: [BLOCKED()],
      rules: new Error("HTTP 403: Forbidden"),
      runs: () => BUILD_GREEN,
    });
    const { result } = await runPromoteWait({ pr: 7, cwd, runGh, sleep: async () => {} });
    expect(promoteWaitExitCode(result)).toBe(3);
    expect(formatPromoteMergeWaitResult(7, result)).toContain(
      "Required checks not compared (rules: HTTP 403: Forbidden).",
    );
  });

  it("a new head SHA restarts the grace window", async () => {
    const cwd = await tmpWorkspace();
    // Reads at 0, 0.5, 1.5, 3.5, 7.5, 12.5, 17.5 ... min; the head changes at the 6th read.
    const views = [1, 2, 3, 4, 5].map(() => BLOCKED("h1")).concat([BLOCKED("h2")]);
    const runGh = fakeChecksGh({ views, runs: () => BUILD_GREEN });
    const { result } = await runPromoteWait({
      pr: 7,
      cwd,
      runGh,
      capMs: 60 * 60_000,
      sleep: async () => {},
    });
    expect(result.outcome).toBe("required_check_missing");
    if (result.outcome !== "required_check_missing") throw new Error("unreachable");
    expect(result.requiredChecks.head).toBe("h2");
    expect(result.waitedMs).toBeGreaterThanOrEqual(12.5 * 60_000 + 10 * 60_000);
  });

  it("a merge after a missing check still exits 0 (the check showed up)", async () => {
    const cwd = await tmpWorkspace();
    const runGh = fakeChecksGh({ views: [BLOCKED(), BLOCKED(), MERGED], runs: () => BUILD_GREEN });
    runGh.mockImplementationOnce(async () => BLOCKED());
    const { result } = await runPromoteWait({ pr: 7, cwd, runGh, sleep: async () => {} });
    expect(result.outcome).toBe("merged");
  });
});

describe("agent-kit promote rules", () => {
  it("runs gh api in the workspace and returns the parsed rules", async () => {
    const cwd = await tmpWorkspace();
    const runGh = vi
      .fn<GhRunner>()
      .mockResolvedValue(
        JSON.stringify([
          { type: "pull_request", parameters: { require_last_push_approval: true }, ruleset_id: 1 },
        ]),
      );
    const r = await runPromoteRules({ base: "main", cwd, runGh });
    expect(runGh).toHaveBeenCalledWith(["api", "repos/{owner}/{repo}/rules/branches/main"], {
      cwd,
    });
    expect(r.ok).toBe(true);
  });

  it("reads allowed_merge_methods so the caller can warn on a squash or rebase base", async () => {
    const cwd = await tmpWorkspace();
    const runGh = vi.fn<GhRunner>().mockResolvedValue(
      JSON.stringify([
        {
          type: "pull_request",
          parameters: { allowed_merge_methods: ["merge", "squash"] },
          ruleset_id: 9,
        },
      ]),
    );
    const r = await runPromoteRules({ base: "main", cwd, runGh });
    expect(r.ok && findPromoteMergeMethodRisk(r.rules)?.risky).toEqual(["squash"]);
    expect(r.ok && formatRulesetPreflight("main", r)).toContain("ruleset warning (main)");
  });

  it("an API error is a note, never a throw", async () => {
    const cwd = await tmpWorkspace();
    const runGh = vi.fn<GhRunner>().mockRejectedValue(new Error("HTTP 404: Not Found"));
    const r = await runPromoteRules({ base: "main", cwd, runGh });
    expect(r).toEqual({ ok: false, note: "HTTP 404: Not Found" });
  });

  it("--pr compares the required checks with that PR's head and names the missing one", async () => {
    const cwd = await tmpWorkspace();
    const runGh = fakeChecksGh({ views: [BLOCKED("h9")], runs: () => BUILD_GREEN });
    const rules = await runPromoteRules({ base: "main", cwd, runGh });
    const read = await runPromoteRulesPrChecks({ pr: 7, rules, cwd, runGh });
    expect(read.ok && read.head).toBe("h9");
    expect(read.ok && read.checks.find((c) => c.verdict === "missing")?.context).toBe(
      "signature-scan",
    );
    const noRules = await runPromoteRulesPrChecks({
      pr: 7,
      rules: { ok: false, note: "gh not found" },
      cwd,
      runGh,
    });
    expect(noRules).toEqual({ ok: false, note: "rules: gh not found" });
  });
});
