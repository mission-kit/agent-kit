import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GuardShellHookFormat } from "../hooks/format-guard-shell.js";
import { resolveHookCli } from "../lifecycle/kit-bin.js";

const execFileAsync = promisify(execFile);

/**
 * Runs the CLI the hooks resolve on the text of a force push to main and requires a `deny`:
 * an older or stale CLI fails open at runtime, without a message. Nothing is pushed.
 */
export async function probeGuardHook(
  root: string,
  format: Exclude<GuardShellHookFormat, "cursor">,
): Promise<"ok" | "stale" | "no-cli"> {
  const argv = (await resolveHookCli(root))?.argv;
  if (!argv) return "no-cli";
  const [bin, ...lead] = argv as [string, ...string[]];
  try {
    const { stdout } = await execFileAsync(
      bin,
      [...lead, "guard", "shell", "--format", format, "--command", "git push --force origin main"],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 10_000,
        env: { ...process.env, ALLOW_MAIN_PUSH: "" },
      },
    );
    const decision = (
      JSON.parse(stdout) as { hookSpecificOutput?: { permissionDecision?: string } }
    ).hookSpecificOutput?.permissionDecision;
    return decision === "deny" ? "ok" : "stale";
  } catch {
    return "stale";
  }
}
