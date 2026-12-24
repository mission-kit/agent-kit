import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const FORGE_EMAIL_TIMEOUT_MS = 3000;

/**
 * Prints only the visibility of the primary address. The filter runs inside
 * `gh`, so the address itself never reaches this process, its output or a log.
 */
export const FORGE_EMAIL_GH_ARGS = [
  "api",
  "user/emails",
  "-q",
  "[.[] | select(.primary)][0].visibility",
];

/**
 * `unknown` covers every case that could not be read: no `gh`, not logged in,
 * a token without the `user:email` scope, a timeout. It never warns.
 */
export type ForgeEmailStatus = "public" | "private" | "unknown";

export interface ForgeEmailReport {
  status: ForgeEmailStatus;
}

export type RunGh = (args: string[]) => Promise<string>;

const runGh: RunGh = async (args) => {
  const { stdout } = await execFileAsync("gh", args, {
    encoding: "utf8",
    timeout: FORGE_EMAIL_TIMEOUT_MS,
  });
  return stdout;
};

/**
 * Whether the GitHub account behind `gh` shows its primary e-mail publicly. A
 * merge made on the GitHub side then records that address in the commit,
 * whatever the local git identity is. Without `gh` on PATH the spawn fails and
 * nothing reaches the network.
 */
export async function assessForgeEmail(run: RunGh = runGh): Promise<ForgeEmailReport> {
  try {
    const visibility = (await run(FORGE_EMAIL_GH_ARGS)).trim();
    return { status: visibility === "public" || visibility === "private" ? visibility : "unknown" };
  } catch {
    return { status: "unknown" };
  }
}

/** Lines for the doctor report; empty unless the address is public. */
export function forgeEmailWarningLines(report: ForgeEmailReport | undefined): string[] {
  if (report?.status !== "public") return [];
  return [
    "forge e-mail: WARN (the primary e-mail of your GitHub account is public, so merges made on GitHub record it in the commit)",
    '  fix: GitHub Settings > Emails > turn on "Keep my email addresses private"',
  ];
}
