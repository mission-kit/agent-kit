#!/usr/bin/env node
/**
 * Merge pull requests labeled `staging-ready` into `staging` from GitHub Actions
 * (.github/workflows/staging-merge.yml). ADR 2026-12-22_server-side-staging-merge.
 *
 *   node scripts/staging-merge.mjs --repo <owner/name>              evaluate and act
 *   node scripts/staging-merge.mjs --repo <owner/name> --dry-run    evaluate, print the plan
 *   node scripts/staging-merge.mjs --fixture <file.json>            same, from a file, no network
 *
 * Every run evaluates all open labeled PRs and performs at most one action, so
 * parallel PRs are serialized:
 *   1. merge (squash, pinned to the evaluated head SHA) the first PR that meets
 *      every condition and contains the staging tip; or
 *   2. when no PR is ready and none that is up to date still has checks running,
 *      update the first green PR that is behind. Its checks run on the new head and
 *      their completion starts the next run.
 *
 * Fails closed: a missing, pending, skipped, cancelled or red required check, a
 * fork head, a draft or another base never merges. The base is a constant.
 *
 * READ_TOKEN (GITHUB_TOKEN: checks, contents and pull-requests read) reads.
 * MERGE_TOKEN (App installation token) updates, merges and comments: GITHUB_TOKEN
 * writes start no workflow runs, so checks and the staging push CI would not run.
 *
 * Exit: 0 acted or nothing to do, 1 a merge or update was refused, 2 usage or read error.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const BASE = "staging";
export const LABEL = "staging-ready";
/** Required checks of the `Protect staging` ruleset. */
export const REQUIRED_CHECKS = ["build", "signature-scan"];
/** Check runs from any other app do not count. */
export const CHECKS_APP = "github-actions";

/**
 * State of one required check from the head SHA's check runs. The newest run of
 * that name decides, so a re-run in progress is pending, not green.
 * @returns {"success" | "pending" | "failed" | "missing"}
 */
export function checkState(name, checkRuns) {
  const newest = checkRuns
    .filter((run) => run.name === name && run.app === CHECKS_APP)
    .sort((a, b) => b.id - a.id)[0];
  if (!newest) return "missing";
  if (newest.status !== "completed") return "pending";
  return newest.conclusion === "success" ? "success" : "failed";
}

/**
 * @param {{ number: number, state: string, draft: boolean, base: string, headRepo: string | null, headSha: string, labels: string[], behindBy: number, checkRuns: Array<{ id: number, name: string, app: string, status: string, conclusion: string | null }> }} pr
 * @param {string} repo
 * @returns {{ number: number, headSha: string, verdict: "ready" | "behind" | "pending" | "blocked", reasons: string[] }}
 */
export function evaluatePr(pr, repo) {
  const result = (verdict, reasons) => ({
    number: pr.number,
    headSha: pr.headSha,
    verdict,
    reasons,
  });

  const blocked = [];
  if (pr.state !== "open") blocked.push(`state is ${pr.state}`);
  if (pr.draft !== false) blocked.push("draft");
  if (pr.base !== BASE) blocked.push(`base is ${pr.base}, not ${BASE}`);
  if (pr.headRepo !== repo) blocked.push("head branch is not in this repository");
  if (!pr.labels.includes(LABEL)) blocked.push(`label ${LABEL} is missing`);
  if (!/^[0-9a-f]{40}$/.test(pr.headSha)) blocked.push("head SHA is not a full commit SHA");
  if (!Number.isInteger(pr.behindBy) || pr.behindBy < 0) blocked.push("behind count is unknown");

  const waiting = [];
  for (const name of REQUIRED_CHECKS) {
    const state = checkState(name, pr.checkRuns);
    if (state === "failed") blocked.push(`check ${name} is not green`);
    else if (state !== "success") waiting.push(`check ${name} is ${state}`);
  }

  if (blocked.length) return result("blocked", [...blocked, ...waiting]);
  if (waiting.length) {
    // Behind and pending: its checks have to finish and then run again after the
    // update, so it does not hold back a branch update of another PR.
    if (pr.behindBy > 0) waiting.push(`${pr.behindBy} commit(s) behind ${BASE}`);
    return result("pending", waiting);
  }
  if (pr.behindBy > 0) return result("behind", [`${pr.behindBy} commit(s) behind ${BASE}`]);
  return result("ready", []);
}

/**
 * Candidates in the order to try; the caller stops at the first that succeeds.
 * @returns {{ evaluations: ReturnType<typeof evaluatePr>[], candidates: Array<{ action: "merge" | "update", number: number, headSha: string }> }}
 */
export function planActions(prs, repo) {
  const ordered = [...prs].sort((a, b) => a.number - b.number);
  const evaluations = ordered.map((pr) => evaluatePr(pr, repo));
  const pick = (verdict, action) =>
    evaluations
      .filter((e) => e.verdict === verdict)
      .map(({ number, headSha }) => ({ action, number, headSha }));

  const candidates = pick("ready", "merge");
  const upToDatePending = evaluations.some(
    (e, i) => e.verdict === "pending" && ordered[i].behindBy === 0,
  );
  if (!upToDatePending) candidates.push(...pick("behind", "update"));
  return { evaluations, candidates };
}

/**
 * @param {ReturnType<typeof planActions>["candidates"]} candidates
 * @param {{ merge: (pr: object) => string, update: (pr: object) => void, comment: (number: number, body: string) => void, log: (line: string) => void }} io
 * @returns {number} exit code
 */
export function runCandidates(candidates, io) {
  let refused = 0;
  for (const candidate of candidates) {
    let sha;
    try {
      if (candidate.action === "merge") sha = io.merge(candidate);
      else io.update(candidate);
    } catch (error) {
      refused++;
      io.log(`::error::#${candidate.number}: ${candidate.action} refused: ${oneLine(error)}`);
      continue;
    }
    if (candidate.action === "update") {
      io.log(`#${candidate.number}: branch updated from ${BASE}; waiting for its checks`);
      return refused ? 1 : 0;
    }
    io.log(`#${candidate.number}: merged into ${BASE} as ${sha}`);
    try {
      io.comment(
        candidate.number,
        `Merged into \`${BASE}\` as ${sha} by the staging-merge workflow.`,
      );
    } catch (error) {
      io.log(`::warning::#${candidate.number}: merge comment failed: ${oneLine(error)}`);
    }
    return refused ? 1 : 0;
  }
  if (!candidates.length) io.log("Nothing to merge or update.");
  return refused ? 1 : 0;
}

function oneLine(error) {
  return String(error?.stderr || error?.message || error)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

function gh(token, args) {
  const out = execFileSync("gh", ["api", ...args], {
    encoding: "utf8",
    env: { ...process.env, GH_TOKEN: token },
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return out.trim() ? JSON.parse(out) : null;
}

/** Open PRs into the base that carry the label, with checks and behind count. */
export function readPrs(repo, api) {
  const open = api([
    "--paginate",
    "--slurp",
    `repos/${repo}/pulls?state=open&base=${BASE}&per_page=100`,
  ]).flat();
  return open
    .filter((pr) => pr.labels.some((label) => label.name === LABEL))
    .map((pr) => {
      const sha = pr.head.sha;
      const runs = api([
        "--paginate",
        "--slurp",
        `repos/${repo}/commits/${sha}/check-runs?per_page=100`,
      ]).flatMap((page) => page.check_runs);
      return {
        number: pr.number,
        state: pr.state,
        draft: pr.draft,
        base: pr.base.ref,
        headRepo: pr.head.repo?.full_name ?? null,
        headSha: sha,
        labels: pr.labels.map((label) => label.name),
        behindBy: api([`repos/${repo}/compare/${BASE}...${sha}`]).behind_by,
        checkRuns: runs.map((run) => ({
          id: run.id,
          name: run.name,
          app: run.app?.slug ?? "",
          status: run.status,
          conclusion: run.conclusion,
        })),
      };
    });
}

function main() {
  const { values } = parseArgs({
    options: {
      repo: { type: "string" },
      fixture: { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const log = (line) => console.log(line);

  let repo = values.repo;
  let prs;
  if (values.fixture) {
    const fixture = JSON.parse(readFileSync(resolve(values.fixture), "utf8"));
    repo = fixture.repo;
    prs = fixture.prs;
  } else {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) throw new Error("--repo <owner/name> is required");
    const readToken = process.env.READ_TOKEN;
    if (!readToken) throw new Error("READ_TOKEN is not set");
    prs = readPrs(repo, (args) => gh(readToken, args));
  }

  const { evaluations, candidates } = planActions(prs, repo);
  for (const e of evaluations) {
    log(`#${e.number}: ${e.verdict}${e.reasons.length ? ` (${e.reasons.join("; ")})` : ""}`);
  }

  if (values.fixture || values["dry-run"]) {
    const next = candidates[0];
    log(next ? `Next: ${next.action} #${next.number} at ${next.headSha}` : "Next: none");
    return 0;
  }

  const mergeToken = process.env.MERGE_TOKEN;
  if (!mergeToken) throw new Error("MERGE_TOKEN is not set: nothing merged");
  const write = (args) => gh(mergeToken, args);
  return runCandidates(candidates, {
    log,
    merge: ({ number, headSha }) => {
      const path = `repos/${repo}/pulls/${number}/merge`;
      const reply = write(["-X", "PUT", path, "-f", "merge_method=squash", "-f", `sha=${headSha}`]);
      if (reply?.merged !== true) throw new Error(reply?.message || "the API did not merge");
      return reply.sha;
    },
    update: ({ number, headSha }) => {
      const path = `repos/${repo}/pulls/${number}/update-branch`;
      write(["-X", "PUT", path, "-f", `expected_head_sha=${headSha}`]);
    },
    comment: (number, body) => {
      write([`repos/${repo}/issues/${number}/comments`, "-f", `body=${body}`]);
    },
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`::error::staging-merge: ${oneLine(error)}`);
    process.exitCode = 2;
  }
}
