import path from "node:path";

/**
 * `agent-kit` bin-alias deprecation (Mission Kit rename, plan
 * `missionkit-rename-2026-11-22` r2, ADR 2026-11-26 decision 2): the primary
 * binary is `missionkit`; `agent-kit` stays as an alias through 6.x with a
 * deprecation notice and is removed in 7.0. Decision 8 fixes the message
 * shape in English; the product is named Agent Kit CLI (decision 15, Amend
 * 2026-12-17). The npm package of decision 14 (`@missionkit/agent-kit`) is not
 * named until it is published (Amend 2026-12-19): the notice names only a
 * command that works today.
 */
export const AGENT_KIT_ALIAS_DEPRECATION =
  "agent-kit is deprecated: the Agent Kit CLI now runs as missionkit. Run: npx missionkit (this alias is removed in 7.0).";

/** True when the process was started through the `agent-kit` bin alias (not `missionkit`). */
export function isAgentKitAliasInvocation(argv1: string | undefined): boolean {
  return path.basename(argv1 ?? "") === "agent-kit";
}

/**
 * Print the deprecation notice to stderr once per invocation when running
 * through the `agent-kit` alias. Returns whether it printed. Never throws.
 */
export function maybePrintAliasDeprecation(
  argv1: string | undefined,
  write: (text: string) => void = (text) => {
    process.stderr.write(text);
  },
): boolean {
  if (!isAgentKitAliasInvocation(argv1)) return false;
  try {
    write(`${AGENT_KIT_ALIAS_DEPRECATION}\n`);
  } catch {
    // stderr unavailable (detached, closed fd): the alias still works.
  }
  return true;
}
