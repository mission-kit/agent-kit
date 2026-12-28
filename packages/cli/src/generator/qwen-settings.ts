/**
 * The kit's two hooks in `.qwen/settings.json`: session context and the shell guard, merged as
 * `hook-settings.ts` says. In this file:
 *   - an `enabled` switch that Qwen Code's `/hooks` wrote stays;
 *   - Qwen Code accepts comments. A file with comments is not plain JSON: it is left as it is
 *     and the steps to do by hand are printed.
 *
 * Qwen Code binds the person's approval to the exact text of the project hooks: any change to
 * the commands below makes it ask everyone again.
 */
import { KIT_PACKAGE_SPEC } from "../lifecycle/version.js";
import { KIT_PATHS } from "../utils/kit-paths.js";
import {
  buildContextHookCommand,
  buildGuardHookCommand,
  PRE_TOOL_USE_EVENT,
  SESSION_START_EVENT,
} from "./claude-session-start-hook.js";
import type { ClaudeSettingsLedger } from "./claude-settings-ledger.js";
import {
  type HookSettingsMerge,
  type HookSettingsSpec,
  hookSettingsDrifted,
  hookSettingsJson,
  type KitHookGroup,
  mergeHookSettings,
  type WriteHookSettingsResult,
  writeHookSettings,
} from "./hook-settings.js";

export const QWEN_SETTINGS_REL = ".qwen/settings.json";
export const QWEN_SETTINGS_LEDGER_REL = KIT_PATHS.contract.qwenSettingsLedger;

/** In the kit's hook commands; identify its entries. */
export const QWEN_SESSION_START_MARKER = "hook session-start --format qwen";
export const QWEN_GUARD_MARKER = "guard shell --format qwen";
export const QWEN_HOOK_MARKERS = [QWEN_SESSION_START_MARKER, QWEN_GUARD_MARKER] as const;

/** Qwen Code runs shell text through these two tools; both take `command` and `directory`. */
export const QWEN_SHELL_MATCHER = "^(run_shell_command|monitor)$";

const PROJECT_DIR_VAR = "QWEN_PROJECT_DIR";

const DEGRADED_TEXT = `Agent Kit: this session has no kit context and no shell guard, because no missionkit or agent-kit CLI could run. The slash commands still work. Fix: npm i -g ${KIT_PACKAGE_SPEC}.`;

/** The kit's groups, by event. `timeout` is in seconds. */
export function qwenHookGroups(): KitHookGroup[] {
  const entry = (name: string, command: string, timeout: number) => ({
    type: "command",
    name,
    command,
    shell: "bash",
    timeout,
  });
  return [
    {
      event: SESSION_START_EVENT,
      marker: QWEN_SESSION_START_MARKER,
      group: {
        hooks: [
          entry(
            "agent-kit-session-start",
            buildContextHookCommand(
              { projectDirVar: PROJECT_DIR_VAR, marker: QWEN_SESSION_START_MARKER },
              DEGRADED_TEXT,
            ),
            15,
          ),
        ],
      },
    },
    {
      event: PRE_TOOL_USE_EVENT,
      marker: QWEN_GUARD_MARKER,
      group: {
        matcher: QWEN_SHELL_MATCHER,
        hooks: [
          entry(
            "agent-kit-guard-shell",
            buildGuardHookCommand({ projectDirVar: PROJECT_DIR_VAR, marker: QWEN_GUARD_MARKER }),
            10,
          ),
        ],
      },
    },
  ];
}

const QWEN_SETTINGS: HookSettingsSpec = {
  settingsRel: QWEN_SETTINGS_REL,
  ledgerRel: QWEN_SETTINGS_LEDGER_REL,
  markers: QWEN_HOOK_MARKERS,
  groups: qwenHookGroups,
  keepKey: "enabled",
};

/** Pure merge of the kit's hooks into the settings text (null when there is no file yet). */
export function mergeQwenSettings(
  existingRaw: string | null,
  options: { ledger?: ClaudeSettingsLedger | null; authorized?: boolean } = {},
): HookSettingsMerge {
  return mergeHookSettings(QWEN_SETTINGS, existingRaw, options);
}

/** What to paste when the kit cannot merge. */
export function qwenManualSteps(): string {
  return [
    `${QWEN_SETTINGS_REL} is not plain JSON the kit can merge into (Qwen Code allows comments, the kit cannot keep them), so it was not touched.`,
    "The slash commands work without it. For session context and the shell guard, add these hooks by hand:",
    "",
    hookSettingsJson(QWEN_SETTINGS),
  ].join("\n");
}

export function writeQwenSettings(rootDir: string): Promise<WriteHookSettingsResult> {
  return writeHookSettings(rootDir, QWEN_SETTINGS);
}

/** Read-only: a write would change the kit's hooks that are in the file. */
export function qwenSettingsDrifted(rootDir: string): Promise<boolean> {
  return hookSettingsDrifted(rootDir, QWEN_SETTINGS);
}
