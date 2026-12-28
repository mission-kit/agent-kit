/**
 * The kit's two hooks in `.codex/hooks.json`: session context and the shell guard, merged as
 * `hook-settings.ts` says (Codex takes the hook shape of Claude Code).
 *
 * Measured on Codex 0.179.0:
 *   - it sets no variable with the project folder and runs a hook in the folder the session
 *     started in, so the command walks up to the folder that has the kit;
 *   - session context over about 2,500 tokens is cut to a preview without
 *     `additionalContextLimit`;
 *   - each person approves the exact hook definition, and Codex asks again when it changes.
 *
 * Codex ran the hooks with bash whatever `SHELL` said. The command is still wrapped in `sh -c`,
 * so it does not depend on that choice.
 */
import { KIT_PACKAGE_SPEC } from "../lifecycle/version.js";
import { KIT_PATHS } from "../utils/kit-paths.js";
import {
  buildContextHookCommand,
  buildGuardHookCommand,
  type HookCommandSpec,
  PRE_TOOL_USE_EVENT,
  RESOLVE_AGENT_KIT_REL,
  SESSION_START_EVENT,
  shellSingleQuote,
} from "./claude-session-start-hook.js";
import {
  type HookSettingsSpec,
  hookSettingsDrifted,
  hookSettingsJson,
  type KitHookGroup,
  type WriteHookSettingsResult,
  writeHookSettings,
} from "./hook-settings.js";

export const CODEX_HOOKS_REL = ".codex/hooks.json";
export const CODEX_HOOKS_LEDGER_REL = KIT_PATHS.contract.codexHooksLedger;

/** In the kit's hook commands; identify its entries. */
export const CODEX_SESSION_START_MARKER = "hook session-start --format codex";
export const CODEX_GUARD_MARKER = "guard shell --format codex";
export const CODEX_HOOK_MARKERS = [CODEX_SESSION_START_MARKER, CODEX_GUARD_MARKER] as const;

/** Codex reports every shell command as `Bash`, with the text in `tool_input.command`. */
export const CODEX_SHELL_MATCHER = "^Bash$";

/** Tokens. The compact context stays well below it; a runaway one is still cut. */
export const CODEX_CONTEXT_LIMIT = 8000;

/** Shell variable of the hook commands, set by `FIND_KIT`. */
const DIR = "AGENT_KIT_CODEX_DIR";

const DEGRADED_TEXT = `Agent Kit: this session has no kit context and no shell guard, because no missionkit or agent-kit CLI could run. The kit skills still work. Fix: npm i -g ${KIT_PACKAGE_SPEC}.`;

/** From the session's folder up to the Git root: the first folder that has the kit's resolver. */
const FIND_KIT = [
  `${DIR}="$(pwd -P)"`,
  'top="$(git rev-parse --show-toplevel 2>/dev/null)"',
  `while [ ! -f "$${DIR}/${RESOLVE_AGENT_KIT_REL}" ] && [ -n "$top" ] && [ "$${DIR}" != "$top" ] && [ "$${DIR}" != / ]; do ${DIR}="$(dirname "$${DIR}")"; done`,
  `cd "$${DIR}"`,
].join("; ");

const inKitFolder = (command: string): string =>
  `sh -c ${shellSingleQuote(`${FIND_KIT}; ${command}`)}`;

/** The kit's groups, by event. `timeout` is in seconds. */
export function codexHookGroups(): KitHookGroup[] {
  const spec = (marker: string): HookCommandSpec => ({
    projectDirVar: DIR,
    marker,
    posixSh: true,
  });
  return [
    {
      event: SESSION_START_EVENT,
      marker: CODEX_SESSION_START_MARKER,
      group: {
        hooks: [
          {
            type: "command",
            command: inKitFolder(
              buildContextHookCommand(spec(CODEX_SESSION_START_MARKER), DEGRADED_TEXT),
            ),
            timeout: 15,
            statusMessage: "Loading Agent Kit session context",
            additionalContextLimit: CODEX_CONTEXT_LIMIT,
          },
        ],
      },
    },
    {
      event: PRE_TOOL_USE_EVENT,
      marker: CODEX_GUARD_MARKER,
      group: {
        matcher: CODEX_SHELL_MATCHER,
        hooks: [
          {
            type: "command",
            command: inKitFolder(buildGuardHookCommand(spec(CODEX_GUARD_MARKER))),
            timeout: 10,
          },
        ],
      },
    },
  ];
}

const CODEX_HOOKS: HookSettingsSpec = {
  settingsRel: CODEX_HOOKS_REL,
  ledgerRel: CODEX_HOOKS_LEDGER_REL,
  markers: CODEX_HOOK_MARKERS,
  groups: codexHookGroups,
};

/** What to paste when the kit cannot merge. */
export function codexManualSteps(): string {
  return [
    `${CODEX_HOOKS_REL} is not a JSON file the kit can merge into, so it was not touched.`,
    "The kit skills work without it. For session context and the shell guard, add these hooks by hand:",
    "",
    hookSettingsJson(CODEX_HOOKS),
  ].join("\n");
}

export function writeCodexHooks(rootDir: string): Promise<WriteHookSettingsResult> {
  return writeHookSettings(rootDir, CODEX_HOOKS);
}

/** Read-only: a write would change the kit's hooks that are in the file. */
export function codexHooksDrifted(rootDir: string): Promise<boolean> {
  return hookSettingsDrifted(rootDir, CODEX_HOOKS);
}
