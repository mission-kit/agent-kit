/**
 * Required checks of the promote base versus the checks reported on the
 * promote PR head (ADR `decisions/2026-12-19_promote-wait-required-check-gap.md`).
 *
 * A required check whose run never started looks, in the PR merge state, like
 * any other `BLOCKED` PR: every visible check can be green while the ruleset's
 * required set is not met. This module reads the required set from the branch
 * rules, reads the check runs and commit statuses on the head SHA, and gives
 * one verdict per required check. Read-only: it never posts a status, edits
 * the PR or re-runs a workflow.
 */

import type { BranchRule, GhApiRunner } from "./promote-ruleset-preflight.js";

/** One entry of `required_status_checks.required_status_checks`. */
export type RequiredCheck = {
  context: string;
  /** App id that must report the check; null = any check run or commit status with that name satisfies it. */
  integrationId: number | null;
  rulesetId?: number;
};

/** Required checks over every `required_status_checks` rule, deduplicated by (context, integration_id). */
export function requiredChecksFromRules(rules: readonly BranchRule[]): RequiredCheck[] {
  const out: RequiredCheck[] = [];
  const seen = new Set<string>();
  for (const rule of rules) {
    if (rule.type !== "required_status_checks") continue;
    const list = rule.parameters?.required_status_checks;
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const o = item as Record<string, unknown>;
      if (typeof o.context !== "string" || !o.context) continue;
      const integrationId =
        typeof o.integration_id === "number" && Number.isInteger(o.integration_id)
          ? o.integration_id
          : null;
      const key = `${o.context}@${integrationId ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const check: RequiredCheck = { context: o.context, integrationId };
      if (rule.rulesetId !== undefined) check.rulesetId = rule.rulesetId;
      out.push(check);
    }
  }
  return out;
}

export type CheckState = "passed" | "pending" | "failed";

export type ReportedCheckRun = { name: string; state: CheckState; appId: number | null };
export type ReportedStatus = { context: string; state: CheckState };

/** `gh api` args for the head SHA's check runs, one JSON object per line. */
export function checkRunsArgs(sha: string, repo?: string): string[] {
  return [
    "api",
    "--paginate",
    `repos/${repo ?? "{owner}/{repo}"}/commits/${sha}/check-runs?per_page=100`,
    "--jq",
    ".check_runs[] | {name: .name, status: .status, conclusion: .conclusion, app_id: .app.id}",
  ];
}

/** `gh api` args for the head SHA's commit statuses (latest per context), one JSON object per line. */
export function commitStatusesArgs(sha: string, repo?: string): string[] {
  return [
    "api",
    "--paginate",
    `repos/${repo ?? "{owner}/{repo}"}/commits/${sha}/status?per_page=100`,
    "--jq",
    ".statuses[] | {context: .context, state: .state}",
  ];
}

/** Conclusions GitHub counts as a met required check. */
const PASSING_CONCLUSIONS: ReadonlySet<string> = new Set(["success", "neutral", "skipped"]);

function parseJsonLines(text: string): Record<string, unknown>[] | null {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    let v: unknown;
    try {
      v = JSON.parse(t);
    } catch {
      return null;
    }
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    out.push(v as Record<string, unknown>);
  }
  return out;
}

/** Parse the `checkRunsArgs` output; null when a line is not a check run object. */
export function parseCheckRuns(text: string): ReportedCheckRun[] | null {
  const rows = parseJsonLines(text);
  if (!rows) return null;
  const out: ReportedCheckRun[] = [];
  for (const r of rows) {
    if (typeof r.name !== "string" || typeof r.status !== "string") return null;
    const conclusion = typeof r.conclusion === "string" ? r.conclusion : null;
    const state: CheckState =
      r.status !== "completed"
        ? "pending"
        : conclusion && PASSING_CONCLUSIONS.has(conclusion)
          ? "passed"
          : "failed";
    out.push({ name: r.name, state, appId: typeof r.app_id === "number" ? r.app_id : null });
  }
  return out;
}

/** Parse the `commitStatusesArgs` output; null when a line is not a status object. */
export function parseCommitStatuses(text: string): ReportedStatus[] | null {
  const rows = parseJsonLines(text);
  if (!rows) return null;
  const out: ReportedStatus[] = [];
  for (const r of rows) {
    if (typeof r.context !== "string" || typeof r.state !== "string") return null;
    const state: CheckState =
      r.state === "success" ? "passed" : r.state === "pending" ? "pending" : "failed";
    out.push({ context: r.context, state });
  }
  return out;
}

export type RequiredCheckVerdict = {
  context: string;
  integrationId: number | null;
  verdict: CheckState | "missing";
  /** Sources that satisfied the entry: `check_run` and/or `status`. */
  matchedBy: Array<"check_run" | "status">;
  /** A same-name check run or status exists but cannot satisfy an entry pinned to another integration. */
  otherSource: boolean;
};

function combine(states: CheckState[]): CheckState | "missing" {
  if (states.length === 0) return "missing";
  if (states.includes("passed")) return "passed";
  if (states.includes("pending")) return "pending";
  return "failed";
}

/**
 * One verdict per required check. With an `integration_id`, only check runs
 * from that app count; without one, any check run or commit status with that
 * name counts. Duplicates: passed if any passed, else pending if any is not
 * completed, else failed; missing means no match at all.
 */
export function classifyRequiredChecks(
  required: readonly RequiredCheck[],
  runs: readonly ReportedCheckRun[],
  statuses: readonly ReportedStatus[],
): RequiredCheckVerdict[] {
  return required.map((req) => {
    const sameNameRuns = runs.filter((r) => r.name === req.context);
    const sameNameStatuses = statuses.filter((s) => s.context === req.context);
    const pinned = req.integrationId !== null;
    const matchingRuns = pinned
      ? sameNameRuns.filter((r) => r.appId === req.integrationId)
      : sameNameRuns;
    const matchingStatuses = pinned ? [] : sameNameStatuses;
    const matchedBy: Array<"check_run" | "status"> = [];
    if (matchingRuns.length > 0) matchedBy.push("check_run");
    if (matchingStatuses.length > 0) matchedBy.push("status");
    return {
      context: req.context,
      integrationId: req.integrationId,
      verdict: combine([...matchingRuns, ...matchingStatuses].map((m) => m.state)),
      matchedBy,
      otherSource:
        pinned && (sameNameStatuses.length > 0 || sameNameRuns.length > matchingRuns.length),
    };
  });
}

export type RequiredChecksRead =
  | { ok: true; head: string; checks: RequiredCheckVerdict[] }
  | { ok: false; note: string };

function failureNote(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "ENOENT") return "gh not found";
  const msg = err instanceof Error ? err.message : String(err);
  const first = msg.split(/\r?\n/).find((l) => l.trim()) ?? "gh api failed";
  return first.trim().slice(0, 200);
}

/**
 * Read the check runs and commit statuses on `head` and classify them against
 * `required`. Never throws: any failed or unreadable read is `ok: false`, and
 * an `ok: false` read must never be taken as a missing check (ADR decision 5).
 */
export async function readRequiredChecks(opts: {
  required: readonly RequiredCheck[];
  head: string;
  repo?: string;
  runGh: GhApiRunner;
}): Promise<RequiredChecksRead> {
  let runsText: string;
  let statusText: string;
  try {
    runsText = await opts.runGh(checkRunsArgs(opts.head, opts.repo));
    statusText = await opts.runGh(commitStatusesArgs(opts.head, opts.repo));
  } catch (err) {
    return { ok: false, note: failureNote(err) };
  }
  const runs = parseCheckRuns(runsText);
  if (!runs) return { ok: false, note: "unreadable check-runs response" };
  const statuses = parseCommitStatuses(statusText);
  if (!statuses) return { ok: false, note: "unreadable commit status response" };
  return {
    ok: true,
    head: opts.head,
    checks: classifyRequiredChecks(opts.required, runs, statuses),
  };
}

/** What satisfies an entry, for the report. */
export function describeRequiredCheckSource(check: { integrationId: number | null }): string {
  return check.integrationId === null
    ? "no integration_id: any check run or commit status with that name satisfies it"
    : `integration_id ${check.integrationId}: only that app's check run satisfies it`;
}

/** `promote rules`: one line naming the base's required checks and what satisfies each; null when there are none. */
export function formatRequiredChecksLine(
  base: string,
  rules: readonly BranchRule[],
): string | null {
  const required = requiredChecksFromRules(rules);
  if (required.length === 0) return null;
  const parts = required.map((r) => `\`${r.context}\` (${describeRequiredCheckSource(r)})`);
  return `required checks (${base}): ${parts.join("; ")}.`;
}

/** One line per required check that is missing or failed on the PR head; an ok line when none is. */
export function formatRequiredCheckVerdicts(
  base: string,
  pr: number,
  read: RequiredChecksRead,
): string {
  if (!read.ok) {
    return `required checks (${base}, PR #${pr}): skipped (${read.note}); advisory only, not a blocker.\n`;
  }
  const bad = read.checks.filter((c) => c.verdict === "missing" || c.verdict === "failed");
  const pending = read.checks.filter((c) => c.verdict === "pending").map((c) => `\`${c.context}\``);
  const pendingTail = pending.length > 0 ? ` Still running: ${pending.join(", ")}.` : "";
  if (bad.length === 0) {
    return `required checks (${base}, PR #${pr}): none missing or failed on head ${read.head}.${pendingTail}\n`;
  }
  const lines = bad.map((c) => {
    const what =
      c.verdict === "missing"
        ? `has no run or status on head ${read.head}`
        : `failed on head ${read.head}`;
    const other = c.otherSource
      ? " A same-name check from another source exists and does not satisfy it."
      : "";
    return `required check (${base}, PR #${pr}): \`${c.context}\` ${what} (${describeRequiredCheckSource(c)}).${other}`;
  });
  return `${lines.join("\n")}\n${pendingTail ? `${pendingTail.trim()}\n` : ""}`;
}
