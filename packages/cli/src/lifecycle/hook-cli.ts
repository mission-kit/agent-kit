import { confirm, isCancel } from "@clack/prompts";
import type { MergeAllowGate } from "../generator/claude-session-start-hook.js";
import { assessEnvironment } from "../readiness/env-checks.js";
import { resolveProjectHookCli } from "./kit-bin.js";
import { KIT_VERSION, pinnedCliSpec } from "./version.js";

/**
 * Whether the installed hooks can find a CLI to run (`kit-bin.ts` has the steps, which are
 * those of `resolve-agent-kit.sh`). `binOnPath` comes from `assessEnvironment()`, which does
 * not count the bin directory npx puts on PATH for its own child only. With none (an
 * npx-only run) the Claude Code SessionStart and Bash guard hooks, and the Grok Build hooks,
 * fail open and check nothing. A file without the execute bit does not count: the shell
 * cannot run it.
 */
export async function hookCliResolvable(
  projectRoot: string,
  options: { binOnPath: boolean; env?: NodeJS.ProcessEnv },
): Promise<boolean> {
  return options.binOnPath || (await resolveProjectHookCli(projectRoot, options.env)) !== null;
}

/**
 * The merge allow gate for install and `update --claude` (public issue #172). An
 * interactive run asks, default No; a non-interactive run cannot ask, so the rows are
 * not written (fail closed).
 */
export function buildMergeAllowGate(
  projectRoot: string,
  options: { nonInteractive: boolean },
): MergeAllowGate {
  return {
    cliResolvable: async () =>
      hookCliResolvable(projectRoot, { binOnPath: (await assessEnvironment()).binOnPath }),
    confirm: options.nonInteractive
      ? null
      : async (rows) => {
          const answer = await confirm({
            message: `No missionkit or agent-kit CLI resolves for the guard hook here, so nothing would deny a merge into main. Allow ${rows.join(", ")} in .claude/settings.json anyway?`,
            initialValue: false,
          });
          return !isCancel(answer) && Boolean(answer);
        },
  };
}

/**
 * The boxed notice printed last when no CLI resolves for the hooks, so a run never
 * ends on output that reads as a working guard (public issue #172).
 */
export function formatHooksOffBlock(
  mergeAllowWithoutCli: readonly string[],
  runtimeVersion: string = KIT_VERSION,
  { qwen = false }: { qwen?: boolean } = {},
): string[] {
  const spec = pinnedCliSpec(runtimeVersion);
  const divider = "─".repeat(60);
  const lines = [
    divider,
    "Hooks are off: no `missionkit` or `agent-kit` CLI for them to run",
    ...(qwen
      ? [
          "The Claude Code, Grok Build and Qwen Code hooks call the Agent Kit CLI,",
          "and none resolves in this project (npx leaves nothing behind). Until one does,",
        ]
      : [
          "The Claude Code and Grok Build hooks call the Agent Kit CLI, and none",
          "resolves in this project (npx leaves nothing behind). Until one does,",
        ]),
    "the Bash guard checks nothing and no session context loads.",
  ];
  if (mergeAllowWithoutCli.length > 0) {
    lines.push(
      `.claude/settings.json allows ${mergeAllowWithoutCli.join(", ")} with no`,
      "guard behind it: a merge into main runs without a prompt.",
    );
  }
  lines.push(
    "Fix it with either one:",
    `  npm i -g ${spec}`,
    `  npm i -D ${spec}   (this project only)`,
    divider,
  );
  return lines;
}
