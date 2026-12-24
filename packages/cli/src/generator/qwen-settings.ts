/**
 * The kit's two hooks in `.qwen/settings.json`: session context and the shell guard. The
 * resolver, the ledger rules and the group merge are those of `claude-session-start-hook.ts`.
 * Differences:
 *   - no permission rows: the guard is a hook that runs only after the person approves it, so
 *     nothing may rely on it;
 *   - a group is refreshed entry by entry, so a hook the user put beside the kit's stays, and
 *     so does an `enabled` switch that Qwen Code's `/hooks` wrote;
 *   - Qwen Code accepts comments in this file. A file with comments is not plain JSON: it is
 *     left as it is and the steps to do by hand are printed.
 *
 * Qwen Code binds the person's approval to the exact text of the project hooks: any change to
 * the commands below makes it ask everyone again.
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isRealWriteTargetContained, resolveContained } from "../lifecycle/paths.js";
import { KIT_PACKAGE_SPEC } from "../lifecycle/version.js";
import { ensureDir } from "../utils/fs.js";
import { KIT_PATHS } from "../utils/kit-paths.js";
import {
  buildContextHookCommand,
  buildGuardHookCommand,
  type ClaudeLedgerAdditions,
  groupHasMarker,
  type HookGroup,
  isPlainObject,
  ledgerGrows,
  PRE_TOOL_USE_EVENT,
  SESSION_START_EVENT,
  type UpsertGroupStatus,
  upsertLedgerAwareGroup,
} from "./claude-session-start-hook.js";
import {
  type ClaudeHookEntryRecord,
  type ClaudeSettingsLedger,
  ClaudeSettingsLedgerSymlinkError,
  loadClaudeSettingsLedger,
  saveClaudeSettingsLedger,
} from "./claude-settings-ledger.js";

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
export function qwenHookGroups(): Array<{ event: string; marker: string; group: HookGroup }> {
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

/** Like `upsertMarkedGroup`, but touches only the kit's entry of a group. */
function upsertMarkedEntry(arr: unknown[], group: HookGroup, marker: string): UpsertGroupStatus {
  const index = arr.findIndex((g) => groupHasMarker(g, marker));
  if (index === -1) {
    arr.push(group);
    return "applied";
  }
  const current = arr[index] as HookGroup;
  const [kitEntry] = group.hooks as Array<Record<string, unknown>>;
  const hooks = (current.hooks as unknown[]).map((hook) => {
    if (!groupHasMarker({ hooks: [hook] }, marker)) return hook;
    const { enabled } = hook as Record<string, unknown>;
    return { ...kitEntry, ...(enabled === undefined ? {} : { enabled }) };
  });
  // The matcher of a group the user shares stays theirs.
  const next = hooks.length > 1 ? { ...current, hooks } : { ...current, ...group, hooks };
  if (JSON.stringify(next) === JSON.stringify(current)) return "unchanged";
  arr[index] = next;
  return "refreshed";
}

export interface QwenSettingsMerge {
  /** Null when the file is not something the kit can merge into. */
  content: string | null;
  status: UpsertGroupStatus | "unavailable";
  additions: ClaudeLedgerAdditions;
  /** Kit hooks missing from the file with no ledger to say whether the user deleted them. */
  pending: ClaudeHookEntryRecord[];
}

/** Pure merge of the kit's hooks into the settings text (null when there is no file yet). */
export function mergeQwenSettings(
  existingRaw: string | null,
  {
    ledger = null,
    authorized = true,
  }: { ledger?: ClaudeSettingsLedger | null; authorized?: boolean } = {},
): QwenSettingsMerge {
  const additions: ClaudeLedgerAdditions = {
    denyRowsWritten: [],
    allowRowsWritten: [],
    hookEntriesWritten: [],
  };
  const pending: ClaudeHookEntryRecord[] = [];
  const unavailable = { content: null, status: "unavailable" as const, additions, pending };

  let root: unknown = {};
  if (existingRaw !== null && existingRaw.trim() !== "") {
    try {
      root = JSON.parse(existingRaw);
    } catch {
      return unavailable;
    }
  }
  if (!isPlainObject(root)) return unavailable;
  const existingHooks = root.hooks ?? {};
  if (!isPlainObject(existingHooks)) return unavailable;

  const hooks = { ...existingHooks };
  const results: UpsertGroupStatus[] = [];
  for (const { event, marker, group } of qwenHookGroups()) {
    const current = hooks[event] ?? [];
    if (!Array.isArray(current)) return unavailable;
    const arr = [...current];
    const result = upsertLedgerAwareGroup(
      { arr, group, event, marker },
      { ledger, authorized },
      additions,
      { hookEntries: pending },
      upsertMarkedEntry,
    );
    results.push(result);
    if (result !== "unchanged") hooks[event] = arr;
  }
  const status =
    (["applied", "refreshed"] as const).find((change) => results.includes(change)) ?? "unchanged";
  if (status === "unchanged") return { content: existingRaw, status, additions, pending };
  const content = `${JSON.stringify({ ...root, hooks }, null, 2)}\n`;
  return { content, status, additions, pending };
}

/** What to paste when the kit cannot merge. */
export function qwenManualSteps(): string {
  const hooks = Object.fromEntries(qwenHookGroups().map(({ event, group }) => [event, [group]]));
  return [
    `${QWEN_SETTINGS_REL} is not plain JSON the kit can merge into (Qwen Code allows comments, the kit cannot keep them), so it was not touched.`,
    "The slash commands work without it. For session context and the shell guard, add these hooks by hand:",
    "",
    JSON.stringify({ hooks }, null, 2),
  ].join("\n");
}

export interface WriteQwenSettingsResult {
  /** `skipped-symlink`: the file, `.qwen/` or the ledger resolves outside the project. */
  status: UpsertGroupStatus | "unavailable" | "skipped-symlink";
  /** Files this call created or changed. */
  written: string[];
}

type LoadedSettings = { raw: string | null; ledger: ClaudeSettingsLedger | null };

/** The settings text and the ledger; null when a symlink takes either outside the project. */
async function load(rootDir: string): Promise<LoadedSettings | "unreadable" | null> {
  const abs = resolveContained(rootDir, QWEN_SETTINGS_REL);
  if (!(await isRealWriteTargetContained(rootDir, abs))) return null;
  let ledger: ClaudeSettingsLedger | null;
  try {
    ledger = await loadClaudeSettingsLedger(rootDir, QWEN_SETTINGS_LEDGER_REL);
  } catch (err) {
    if (err instanceof ClaudeSettingsLedgerSymlinkError) return null;
    throw err;
  }
  try {
    return { raw: await readFile(abs, "utf8"), ledger };
  } catch (err) {
    // Only a missing file may be created: one that cannot be read is the user's.
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { raw: null, ledger } : "unreadable";
  }
}

export async function writeQwenSettings(rootDir: string): Promise<WriteQwenSettingsResult> {
  const loaded = await load(rootDir);
  if (loaded === null) return { status: "skipped-symlink", written: [] };
  if (loaded === "unreadable") return { status: "unavailable", written: [] };
  const { raw, ledger } = loaded;
  const merged = mergeQwenSettings(raw, { ledger });
  if (merged.status === "unavailable") return { status: "unavailable", written: [] };

  const written: string[] = [];
  if (merged.status !== "unchanged" && merged.content !== null) {
    const abs = resolveContained(rootDir, QWEN_SETTINGS_REL);
    await ensureDir(path.dirname(abs));
    await writeFile(abs, merged.content, "utf8");
    written.push(QWEN_SETTINGS_REL);
  }
  if (ledgerGrows(ledger, merged.additions)) {
    await saveClaudeSettingsLedger(rootDir, merged.additions, {
      overwriteInvalid: true,
      ledgerRel: QWEN_SETTINGS_LEDGER_REL,
    });
    written.push(QWEN_SETTINGS_LEDGER_REL);
  }
  return { status: merged.status, written };
}

/**
 * Read-only: true when a write would change the kit's hooks in a settings file that has at
 * least one of them. A hook the ledger says the user deleted is not drift.
 */
export async function qwenSettingsDrifted(rootDir: string): Promise<boolean> {
  const loaded = await load(rootDir);
  if (loaded === null || loaded === "unreadable" || loaded.raw === null) return false;
  const { raw, ledger } = loaded;
  if (!QWEN_HOOK_MARKERS.some((marker) => raw.includes(marker))) return false;
  const { status, pending } = mergeQwenSettings(raw, { ledger, authorized: false });
  return status === "applied" || status === "refreshed" || pending.length > 0;
}
