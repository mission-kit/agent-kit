import { assessEnvironment } from "../readiness/env-checks.js";
import { resolveProjectHookCli } from "./kit-bin.js";
import { cliCommand, isNpxRun } from "./npx-run.js";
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

/** `hookCliResolvable` for this machine, asked only when a harness needs the answer. */
export function buildHookCliCheck(projectRoot: string): () => Promise<boolean> {
  return async () =>
    hookCliResolvable(projectRoot, { binOnPath: (await assessEnvironment()).binOnPath });
}

/**
 * The command that installs a CLI the hooks can find. From npx it is the form the user just
 * ran; `setup-global` also moves an npm prefix that this user cannot write to.
 */
export function installCliCommand(
  runtimeVersion: string = KIT_VERSION,
  npmPrefixWritable = true,
): string {
  if (isNpxRun()) return cliCommand("setup-global");
  const spec = pinnedCliSpec(runtimeVersion);
  return npmPrefixWritable ? `npm i -g ${spec}` : `npx -y ${spec} setup-global`;
}

/** The same news in one line, for a run that ends on the next step (`install`). */
export function formatHooksOffLine(
  npmPrefixWritable: boolean,
  runtimeVersion: string = KIT_VERSION,
): string {
  return `Hooks are off (no session context, no shell guard) until the CLI is installed: ${installCliCommand(runtimeVersion, npmPrefixWritable)}`;
}

/**
 * The boxed notice printed last when no CLI resolves for the hooks, so a run never
 * ends on output that reads as a working guard (public issue #172).
 */
export function formatHooksOffBlock(
  mergeAllowWithoutCli: readonly string[],
  runtimeVersion: string = KIT_VERSION,
  { alsoHooked = [] }: { alsoHooked?: readonly string[] } = {},
): string[] {
  const spec = pinnedCliSpec(runtimeVersion);
  const divider = "─".repeat(60);
  const lines = [
    divider,
    "Hooks are off: no `missionkit` or `agent-kit` CLI for them to run",
    ...(alsoHooked.length > 0
      ? [
          `The ${["Claude Code", "Grok Build", ...alsoHooked].join(", ").replace(/, ([^,]*)$/, " and $1")} hooks call the Agent Kit CLI,`,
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
    `  ${installCliCommand(runtimeVersion)}`,
    `  npm i -D ${spec}   (this project only)`,
    divider,
  );
  return lines;
}
