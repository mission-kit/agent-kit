import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { defineCommand } from "citty";
import { loadContextConfig } from "../lifecycle/context-config.js";
import {
  checkPromoteAncestry,
  formatPromoteMergeWaitResult,
  PROMOTE_ANCESTRY_BROKEN_EXIT_CODE,
  PROMOTE_PR_VIEW_FIELDS,
  PROMOTE_REQUIRED_CHECK_MISSING_EXIT_CODE,
  type PromoteMergeWaitResult,
  parsePromotePrView,
  promoteCompareArgs,
  resolvePromoteMergeWaitMs,
  waitForPromoteMerge,
} from "../plan-loop/promote-merge-wait.js";
import {
  formatRequiredChecksLine,
  formatRequiredCheckVerdicts,
  type RequiredChecksRead,
  readRequiredChecks,
  requiredChecksFromRules,
} from "../plan-loop/promote-required-checks.js";
import {
  findPromoteMergeMethodRisk,
  findUnmodeledRuleParameters,
  formatRulesetPreflight,
  type RulesetPreflight,
  rulesetPreflightFromGh,
} from "../plan-loop/promote-ruleset-preflight.js";

const execFileAsync = promisify(execFile);

export type GhRunner = (args: string[], opts: { cwd: string }) => Promise<string>;

const defaultRunGh: GhRunner = async (args, opts) => {
  const { stdout } = await execFileAsync("gh", args, {
    cwd: opts.cwd,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    timeout: 30_000,
  });
  return stdout;
};

/**
 * Exit code per outcome: 0 merged, 4 merged as a squash or rebase (staging is
 * no longer an ancestor of main; report the repair), 3 cap reached (open the
 * Ask), 5 a required check never reported on the head (report the recovery;
 * /run-plan-all: deferred-operator, no re-wait), 1 closed without a merge.
 */
export function promoteWaitExitCode(result: PromoteMergeWaitResult): number {
  if (result.outcome === "merged") {
    return result.ancestry?.status === "squash_or_rebase" ? PROMOTE_ANCESTRY_BROKEN_EXIT_CODE : 0;
  }
  if (result.outcome === "timeout") return 3;
  if (result.outcome === "required_check_missing") return PROMOTE_REQUIRED_CHECK_MISSING_EXIT_CODE;
  return 1;
}

/**
 * Required-check reader for the wait: the base rules are read once (first
 * BLOCKED read) and reused; a failed or empty rules read is a note, never a
 * missing check.
 */
export function makeRequiredChecksReader(opts: {
  base: () => string;
  repo?: string;
  runGh: (args: string[]) => Promise<string>;
}): (head: string) => Promise<RequiredChecksRead> {
  let required: ReturnType<typeof requiredChecksFromRules> | null = null;
  return async (head) => {
    if (!required) {
      const rules = await rulesetPreflightFromGh({
        base: opts.base(),
        repo: opts.repo,
        runGh: opts.runGh,
      });
      if (!rules.ok) return { ok: false, note: `rules: ${rules.note}` };
      const list = requiredChecksFromRules(rules.rules);
      if (list.length === 0) return { ok: false, note: "the base rules list no required checks" };
      required = list;
    }
    return readRequiredChecks({ required, head, repo: opts.repo, runGh: opts.runGh });
  };
}

export function promotePrViewArgs(pr: number, repo?: string): string[] {
  const args = ["pr", "view", String(pr), "--json", PROMOTE_PR_VIEW_FIELDS];
  if (repo) args.push("--repo", repo);
  return args;
}

/**
 * Read-only bounded wait. Never merges, never pushes, never tags. After a
 * merge it checks, read-only, that the PR head is an ancestor of the merge
 * commit (no squash or rebase promote). It never repairs.
 */
export async function runPromoteWait(opts: {
  pr: number;
  cwd: string;
  repo?: string;
  capMs?: number;
  runGh?: GhRunner;
  sleep?: (ms: number) => Promise<void>;
  graceMs?: number;
}): Promise<{ result: PromoteMergeWaitResult; capMs: number }> {
  const runGh = opts.runGh ?? defaultRunGh;
  const capMs = opts.capMs ?? resolvePromoteMergeWaitMs(await loadContextConfig(opts.cwd));
  let base = "main";
  const result = await waitForPromoteMerge({
    capMs,
    sleep: opts.sleep,
    graceMs: opts.graceMs,
    readPr: async () => {
      const pr = parsePromotePrView(
        await runGh(promotePrViewArgs(opts.pr, opts.repo), { cwd: opts.cwd }),
      );
      if (pr?.baseRefName) base = pr.baseRefName;
      return pr;
    },
    readRequiredChecks: makeRequiredChecksReader({
      base: () => base,
      repo: opts.repo,
      runGh: (args) => runGh(args, { cwd: opts.cwd }),
    }),
  });
  if (result.outcome === "merged") {
    result.ancestry = await checkPromoteAncestry({
      pr: result.pr,
      readCompare: (mergeCommit, head) =>
        runGh(promoteCompareArgs(mergeCommit, head, opts.repo), { cwd: opts.cwd }),
    });
  }
  return { result, capMs };
}

const waitCommand = defineCommand({
  meta: {
    name: "wait",
    description:
      "Wait, read-only and bounded, for the operator merge of a staging→main promote PR; at the cap (config promoteMergeWaitMs, default 60 min) print the promote-merge-wait Ask and exit 3; exit 4 when it was merged as a squash or rebase (staging no longer an ancestor of main); exit 5 when a required check of the base never reported on the head for 10 min while the PR is BLOCKED (prints the recovery)",
  },
  args: {
    pr: { type: "string", description: "Promote PR number", required: true },
    repo: { type: "string", description: "owner/name (default: the checkout's gh repo)" },
    "cap-minutes": {
      type: "string",
      description: "Override the cap for this run (minutes; clamped like the config key)",
    },
    json: { type: "boolean", description: "Print the result as JSON", default: false },
    cwd: { type: "string", description: "Workspace folder (default: current directory)" },
  },
  async run({ args }) {
    const pr = Number.parseInt(String(args.pr), 10);
    if (!Number.isInteger(pr) || pr <= 0) {
      process.stderr.write("--pr must be a positive PR number.\n");
      process.exitCode = 1;
      return;
    }
    const root = path.resolve(typeof args.cwd === "string" && args.cwd ? args.cwd : ".");
    const capArg = args["cap-minutes"];
    const capMs =
      typeof capArg === "string" && capArg
        ? resolvePromoteMergeWaitMs({ promoteMergeWaitMs: Number(capArg) * 60_000 })
        : undefined;
    const { result } = await runPromoteWait({
      pr,
      cwd: root,
      repo: typeof args.repo === "string" && args.repo ? args.repo : undefined,
      capMs,
    });
    process.stdout.write(
      args.json ? `${JSON.stringify(result, null, 2)}\n` : formatPromoteMergeWaitResult(pr, result),
    );
    process.exitCode = promoteWaitExitCode(result);
  },
});

/** Advisory ruleset preflight for the promote base. Never blocks: always exit 0. */
export async function runPromoteRules(opts: {
  base: string;
  cwd: string;
  repo?: string;
  runGh?: GhRunner;
}): Promise<RulesetPreflight> {
  const runGh = opts.runGh ?? defaultRunGh;
  return rulesetPreflightFromGh({
    base: opts.base,
    repo: opts.repo,
    runGh: (args) => runGh(args, { cwd: opts.cwd }),
  });
}

/**
 * `promote rules --pr <N>`: compare the base's required checks with the
 * checks on that PR's head. Advisory; any failed read is a note.
 */
export async function runPromoteRulesPrChecks(opts: {
  pr: number;
  rules: RulesetPreflight;
  cwd: string;
  repo?: string;
  runGh?: GhRunner;
}): Promise<RequiredChecksRead> {
  const runGh = opts.runGh ?? defaultRunGh;
  if (!opts.rules.ok) return { ok: false, note: `rules: ${opts.rules.note}` };
  const required = requiredChecksFromRules(opts.rules.rules);
  if (required.length === 0) return { ok: false, note: "the base rules list no required checks" };
  let head: string | null = null;
  try {
    head =
      parsePromotePrView(await runGh(promotePrViewArgs(opts.pr, opts.repo), { cwd: opts.cwd }))
        ?.headRefOid ?? null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, note: (msg.split(/\r?\n/)[0] ?? "gh pr view failed").slice(0, 200) };
  }
  if (!head) return { ok: false, note: `PR #${opts.pr} has no readable head SHA` };
  return readRequiredChecks({
    required,
    head,
    repo: opts.repo,
    runGh: (args) => runGh(args, { cwd: opts.cwd }),
  });
}

const rulesCommand = defineCommand({
  meta: {
    name: "rules",
    description:
      "Promote preflight: read the base branch rules (gh api .../rules/branches/<base>), print each rule parameter the kit does not model, warn when the base allows a squash or rebase merge, and list the required checks (with --pr: name each one missing or failed on that PR's head); advisory, always exit 0",
  },
  args: {
    base: { type: "string", description: "Promote base branch (default: main)", default: "main" },
    repo: { type: "string", description: "owner/name (default: the checkout's gh repo)" },
    pr: {
      type: "string",
      description: "Promote PR number: compare the required checks with the checks on its head",
    },
    json: {
      type: "boolean",
      description: "Print the unmodeled parameters as JSON",
      default: false,
    },
    cwd: { type: "string", description: "Workspace folder (default: current directory)" },
  },
  async run({ args }) {
    const base = typeof args.base === "string" && args.base ? args.base : "main";
    const root = path.resolve(typeof args.cwd === "string" && args.cwd ? args.cwd : ".");
    const repo = typeof args.repo === "string" && args.repo ? args.repo : undefined;
    const result = await runPromoteRules({ base, cwd: root, repo });
    const prNum =
      typeof args.pr === "string" && args.pr ? Number.parseInt(args.pr, 10) : Number.NaN;
    const prChecks =
      Number.isInteger(prNum) && prNum > 0
        ? await runPromoteRulesPrChecks({ pr: prNum, rules: result, cwd: root, repo })
        : null;
    if (args.json) {
      const payload = result.ok
        ? {
            ok: true,
            base,
            unmodeled: findUnmodeledRuleParameters(result.rules),
            mergeMethods: findPromoteMergeMethodRisk(result.rules),
            requiredChecks: requiredChecksFromRules(result.rules),
            ...(prChecks ? { prChecks } : {}),
          }
        : { ok: false, base, note: result.note };
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stdout.write(formatRulesetPreflight(base, result));
      const required = result.ok ? formatRequiredChecksLine(base, result.rules) : null;
      if (required) process.stdout.write(`${required}\n`);
      if (prChecks) process.stdout.write(formatRequiredCheckVerdicts(base, prNum, prChecks));
    }
    process.exitCode = 0;
  },
});

export const promoteCommand = defineCommand({
  meta: {
    name: "promote",
    description:
      "Read-only helpers for the staging→main promote PR (`wait`: bounded wait for the operator merge; `rules`: ruleset preflight)",
  },
  subCommands: { wait: waitCommand, rules: rulesCommand },
});
