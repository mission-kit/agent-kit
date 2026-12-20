import { describe, expect, it, vi } from "vitest";
import {
  checkRunsArgs,
  classifyRequiredChecks,
  commitStatusesArgs,
  formatRequiredChecksLine,
  formatRequiredCheckVerdicts,
  parseCheckRuns,
  parseCommitStatuses,
  readRequiredChecks,
  requiredChecksFromRules,
} from "./promote-required-checks.js";
import type { BranchRule } from "./promote-ruleset-preflight.js";

/** Shape of `gh api repos/<o>/<r>/rules/branches/main` on agent-kit-dev, 2026-12-19. */
const MAIN_RULES: BranchRule[] = [
  { type: "deletion", rulesetId: 28432590 },
  {
    type: "required_status_checks",
    rulesetId: 28432590,
    parameters: {
      do_not_enforce_on_create: false,
      required_status_checks: [{ context: "build" }, { context: "signature-scan" }],
      strict_required_status_checks_policy: true,
    },
  },
];

const run = (name: string, status: string, conclusion: string | null, app_id = 15368) =>
  JSON.stringify({ name, status, conclusion, app_id });

describe("requiredChecksFromRules", () => {
  it("reads every required_status_checks entry, with or without integration_id, deduplicated", () => {
    const rules: BranchRule[] = [
      ...MAIN_RULES,
      {
        type: "required_status_checks",
        rulesetId: 7,
        parameters: {
          required_status_checks: [
            { context: "build" },
            { context: "deploy", integration_id: 42 },
            { context: "" },
            "junk",
          ],
        },
      },
    ];
    expect(requiredChecksFromRules(rules)).toEqual([
      { context: "build", integrationId: null, rulesetId: 28432590 },
      { context: "signature-scan", integrationId: null, rulesetId: 28432590 },
      { context: "deploy", integrationId: 42, rulesetId: 7 },
    ]);
  });

  it("is empty when no rule requires checks", () => {
    expect(requiredChecksFromRules([{ type: "deletion" }])).toEqual([]);
  });
});

describe("check reads", () => {
  it("paginates check runs and commit statuses on the head SHA", () => {
    expect(checkRunsArgs("abc")).toEqual([
      "api",
      "--paginate",
      "repos/{owner}/{repo}/commits/abc/check-runs?per_page=100",
      "--jq",
      ".check_runs[] | {name: .name, status: .status, conclusion: .conclusion, app_id: .app.id}",
    ]);
    expect(commitStatusesArgs("abc", "o/r")[2]).toBe("repos/o/r/commits/abc/status?per_page=100");
  });

  it("maps conclusions: success, neutral and skipped pass; not completed is pending; the rest failed", () => {
    const text = [
      run("a", "completed", "success"),
      run("b", "completed", "skipped"),
      run("c", "in_progress", null),
      run("d", "completed", "failure"),
      run("e", "completed", "neutral"),
      "",
    ].join("\n");
    expect(parseCheckRuns(text)?.map((r) => r.state)).toEqual([
      "passed",
      "passed",
      "pending",
      "failed",
      "passed",
    ]);
    expect(parseCheckRuns("")).toEqual([]);
    expect(parseCheckRuns("not json")).toBeNull();
    expect(parseCheckRuns(JSON.stringify({ status: "completed" }))).toBeNull();
  });

  it("maps commit status states", () => {
    const text = ["success", "pending", "failure", "error"]
      .map((state, i) => JSON.stringify({ context: `s${i}`, state }))
      .join("\n");
    expect(parseCommitStatuses(text)?.map((s) => s.state)).toEqual([
      "passed",
      "pending",
      "failed",
      "failed",
    ]);
    expect(parseCommitStatuses("[1]")).toBeNull();
  });
});

describe("classifyRequiredChecks", () => {
  const required = requiredChecksFromRules(MAIN_RULES);

  it("missing: signature-scan has no run while build is green (the 2026-12-02 shape)", () => {
    const runs = parseCheckRuns(
      [run("build", "completed", "skipped"), run("build", "completed", "success")].join("\n"),
    );
    const verdicts = classifyRequiredChecks(required, runs ?? [], []);
    expect(verdicts.map((v) => [v.context, v.verdict])).toEqual([
      ["build", "passed"],
      ["signature-scan", "missing"],
    ]);
  });

  it("duplicates: passed wins, then pending, then failed", () => {
    const runs = parseCheckRuns(
      [
        run("build", "completed", "failure"),
        run("build", "queued", null),
        run("signature-scan", "completed", "failure"),
      ].join("\n"),
    );
    const verdicts = classifyRequiredChecks(required, runs ?? [], []);
    expect(verdicts.map((v) => v.verdict)).toEqual(["pending", "failed"]);
  });

  it("without integration_id a commit status satisfies the entry and is named as the source", () => {
    const [v] = classifyRequiredChecks(
      [{ context: "signature-scan", integrationId: null }],
      [],
      [{ context: "signature-scan", state: "passed" }],
    );
    expect(v).toMatchObject({ verdict: "passed", matchedBy: ["status"], otherSource: false });
  });

  it("with integration_id only that app's check run counts; others are reported as another source", () => {
    const pinned = [{ context: "deploy", integrationId: 42 }];
    const runs = parseCheckRuns(run("deploy", "completed", "success", 15368)) ?? [];
    const statuses = [{ context: "deploy", state: "passed" as const }];
    expect(classifyRequiredChecks(pinned, runs, statuses)[0]).toMatchObject({
      verdict: "missing",
      matchedBy: [],
      otherSource: true,
    });
    const ok = parseCheckRuns(run("deploy", "completed", "success", 42)) ?? [];
    expect(classifyRequiredChecks(pinned, ok, [])[0]).toMatchObject({
      verdict: "passed",
      matchedBy: ["check_run"],
      otherSource: false,
    });
  });
});

describe("readRequiredChecks", () => {
  const required = requiredChecksFromRules(MAIN_RULES);

  it("reads both sources and classifies", async () => {
    const runGh = vi.fn(async (args: string[]) =>
      String(args[2]).includes("check-runs") ? run("build", "completed", "success") : "",
    );
    const r = await readRequiredChecks({ required, head: "h1", runGh });
    expect(r.ok && r.checks.map((c) => c.verdict)).toEqual(["passed", "missing"]);
    expect(runGh).toHaveBeenCalledTimes(2);
  });

  it("a failed or unreadable read is a note, never a missing check", async () => {
    const fail = await readRequiredChecks({
      required,
      head: "h1",
      runGh: async () => {
        throw new Error("HTTP 502: Bad Gateway\nbody");
      },
    });
    expect(fail).toEqual({ ok: false, note: "HTTP 502: Bad Gateway" });
    const junk = await readRequiredChecks({ required, head: "h1", runGh: async () => "<html>" });
    expect(junk).toEqual({ ok: false, note: "unreadable check-runs response" });
  });
});

describe("promote rules formatting", () => {
  it("lists the required set and says no integration_id lets any source satisfy it", () => {
    expect(formatRequiredChecksLine("main", MAIN_RULES)).toBe(
      "required checks (main): `build` (no integration_id: any check run or commit status with that name satisfies it); `signature-scan` (no integration_id: any check run or commit status with that name satisfies it).",
    );
    expect(formatRequiredChecksLine("main", [{ type: "deletion" }])).toBeNull();
  });

  it("names a missing and a failed check on the PR head; ok line otherwise", () => {
    const text = formatRequiredCheckVerdicts("main", 9, {
      ok: true,
      head: "h1",
      checks: [
        {
          context: "build",
          integrationId: null,
          verdict: "failed",
          matchedBy: ["check_run"],
          otherSource: false,
        },
        {
          context: "signature-scan",
          integrationId: null,
          verdict: "missing",
          matchedBy: [],
          otherSource: false,
        },
      ],
    });
    expect(text).toContain("required check (main, PR #9): `build` failed on head h1");
    expect(text).toContain(
      "required check (main, PR #9): `signature-scan` has no run or status on head h1",
    );
    expect(formatRequiredCheckVerdicts("main", 9, { ok: true, head: "h1", checks: [] })).toBe(
      "required checks (main, PR #9): none missing or failed on head h1.\n",
    );
    expect(formatRequiredCheckVerdicts("main", 9, { ok: false, note: "gh not found" })).toContain(
      "skipped (gh not found)",
    );
  });
});
