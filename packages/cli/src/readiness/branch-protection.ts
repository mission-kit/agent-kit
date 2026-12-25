import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseRemoteUrl } from "../lifecycle/remote-issues.js";

const execFileAsync = promisify(execFile);

/** Per call. The calls run in two rounds, so a dead network costs at most twice this. */
const CALL_TIMEOUT_MS = 3000;

/**
 * `unknown` covers every answer that could not be read: no `gh`, not logged in, no
 * access, offline, a timeout, a repository that is not on github.com, a branch that does
 * not exist. It never warns: "could not read" is not "unprotected".
 */
export type BranchProtectionStatus = "protected" | "unprotected" | "unknown";

export interface BranchProtectionReport {
  status: BranchProtectionStatus;
  /** Branches GitHub reports with neither a ruleset rule nor classic protection. */
  unprotected: string[];
}

export type RunTool = (command: "gh" | "git", args: string[]) => Promise<string>;

const runTool =
  (cwd: string): RunTool =>
  async (command, args) => {
    const { stdout } = await execFileAsync(command, args, {
      cwd,
      encoding: "utf8",
      timeout: CALL_TIMEOUT_MS,
    });
    return stdout;
  };

/** The host is explicit, so a `GH_HOST` for another server does not redirect the question. */
const GH_API = ["api", "--hostname", "github.com"];

/** `owner/name` of a github.com remote (or an ssh alias such as `github-work`), else null. */
function githubRepo(remoteUrl: string): string | null {
  const remote = parseRemoteUrl(remoteUrl);
  if (!remote || !/^[\w.-]+\/[\w.-]+$/.test(remote.repo)) return null;
  const alias = !remote.host.includes(".") && remote.host.includes("github");
  return remote.host === "github.com" || remote.host === "ssh.github.com" || alias
    ? remote.repo
    : null;
}

const UNKNOWN: BranchProtectionReport = { status: "unknown", unprotected: [] };

async function branchStatus(
  run: RunTool,
  repo: string,
  branch: string,
): Promise<BranchProtectionStatus> {
  const name = encodeURIComponent(branch);
  const read = (route: string, filter: string) =>
    run("gh", [...GH_API, `repos/${repo}/${route}`, "-q", filter]).then(
      (out) => out.trim(),
      () => "",
    );
  const [flag, rules] = await Promise.all([
    read(`branches/${name}`, ".protected"),
    read(`rules/branches/${name}`, "length"),
  ]);
  if (flag === "true" || /^[1-9]\d*$/.test(rules)) return "protected";
  // Both reads have to say "nothing"; one that failed leaves the answer open.
  return flag === "false" && rules === "0" ? "unprotected" : "unknown";
}

/**
 * Whether GitHub protects the default branch and `main` of `origin` (rulesets or classic
 * branch protection). Only GET requests, through the user's own `gh`. Without a github.com
 * origin nothing reaches the network.
 */
export async function assessBranchProtection(
  rootDir: string,
  run: RunTool = runTool(rootDir),
): Promise<BranchProtectionReport> {
  try {
    const repo = githubRepo(await run("git", ["remote", "get-url", "origin"]));
    if (!repo) return UNKNOWN;
    const defaultBranch = (
      await run("gh", [...GH_API, `repos/${repo}`, "-q", ".default_branch"])
    ).trim();
    if (!defaultBranch || defaultBranch === "null") return UNKNOWN;
    const branches = [...new Set([defaultBranch, "main"])];
    const statuses = await Promise.all(branches.map((b) => branchStatus(run, repo, b)));
    const unprotected = branches.filter((_, i) => statuses[i] === "unprotected");
    if (unprotected.length > 0) return { status: "unprotected", unprotected };
    // `main` may not exist: the default branch decides.
    return { status: statuses[0] ?? "unknown", unprotected };
  } catch {
    return UNKNOWN;
  }
}

/** Lines for the doctor report; empty unless GitHub answered that a branch is unprotected. */
export function branchProtectionWarningLines(report: BranchProtectionReport | undefined): string[] {
  if (report?.status !== "unprotected") return [];
  const names = report.unprotected.map((b) => `\`${b}\``).join(" and ");
  return [
    `branch protection: WARN (GitHub has no ruleset and no classic protection for ${names}, so the server accepts a direct push; the kit's guard and git hooks run only on this machine)`,
    "  fix: GitHub Settings > Rules > Rulesets > require a pull request and your CI checks",
  ];
}
