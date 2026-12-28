/**
 * `Harness.remove` of Claude Code, and its two halves for any harness with one pointer file
 * per command and a settings file with a ledger (`HarnessFiles`). Deletes an adapter only
 * when it is the kit's text and still matches the managed-hash ledger, and takes out of the
 * settings file only the marked hooks, the kit status line and the permission rows the
 * settings ledger records.
 * The settings ledger also records a kit row the user had written first, so such a row goes too.
 */
import { readFile, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import {
  CLAUDE_ADAPTER_MARKER,
  CLAUDE_COMMANDS_DIR_REL,
} from "../generator/claude-command-adapters.js";
import {
  CLAUDE_SETTINGS_REL,
  GUARD_SHELL_HOOK_MARKER,
  SESSION_START_HOOK_MARKER,
} from "../generator/claude-session-start-hook.js";
import {
  CLAUDE_SETTINGS_LEDGER_REL,
  type ClaudeSettingsLedger,
  loadClaudeSettingsLedger,
} from "../generator/claude-settings-ledger.js";
import { isKitStatusLine } from "../generator/claude-statusline-setting.js";
import { contentHash, loadManagedHashLedger, saveManagedHashLedger } from "../lifecycle/overlay.js";
import { isRealWriteTargetContained, resolveContained } from "../lifecycle/paths.js";
import { replaceFile } from "../utils/fs.js";
import { coversPath, type HarnessRemoveResult } from "./types.js";

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

/** What tells the files of one harness apart from the user's. */
export interface HarnessFiles {
  commandsDirRel: string;
  adapterMarker: string;
  settingsRel: string;
  ledgerRel: string;
  hookMarkers: readonly string[];
}

const CLAUDE_FILES: HarnessFiles = {
  commandsDirRel: CLAUDE_COMMANDS_DIR_REL,
  adapterMarker: CLAUDE_ADAPTER_MARKER,
  settingsRel: CLAUDE_SETTINGS_REL,
  ledgerRel: CLAUDE_SETTINGS_LEDGER_REL,
  hookMarkers: [SESSION_START_HOOK_MARKER, GUARD_SHELL_HOOK_MARKER],
};

/** Set `key` to `list`, or drop the key when the list is empty. */
function setOrDrop(target: JsonObject, key: string, list: unknown[]): void {
  if (list.length > 0) target[key] = list;
  else delete target[key];
}

/** The settings object without what the kit wrote; `null` when there is nothing of the kit in it. */
export function stripKitSettings(
  settings: JsonObject,
  ledger: ClaudeSettingsLedger | null,
  hookMarkers: readonly string[] = CLAUDE_FILES.hookMarkers,
): JsonObject | null {
  const next = structuredClone(settings);
  const isKitHook = (hook: unknown): boolean => {
    const command = asObject(hook)?.command;
    return typeof command === "string" && hookMarkers.some((marker) => command.includes(marker));
  };

  const hooks = asObject(next.hooks);
  for (const [event, groups] of Object.entries(hooks ?? {})) {
    if (!hooks || !Array.isArray(groups)) continue;
    const kept = groups.flatMap((group) => {
      const entries = asObject(group)?.hooks;
      if (!Array.isArray(entries) || !entries.some(isKitHook)) return [group];
      const own = entries.filter((entry) => !isKitHook(entry));
      return own.length > 0 ? [{ ...group, hooks: own }] : [];
    });
    if (groups.length > 0) setOrDrop(hooks, event, kept);
  }
  if (hooks && Object.keys(hooks).length === 0) delete next.hooks;

  const permissions = asObject(next.permissions);
  const written = { deny: ledger?.denyRowsWritten ?? [], allow: ledger?.allowRowsWritten ?? [] };
  for (const kind of ["deny", "allow"] as const) {
    const rows = permissions?.[kind];
    if (!permissions || !Array.isArray(rows)) continue;
    const kept = rows.filter((row) => !written[kind].includes(row));
    if (kept.length !== rows.length) setOrDrop(permissions, kind, kept);
  }
  if (permissions && Object.keys(permissions).length === 0) delete next.permissions;

  if (isKitStatusLine(next.statusLine)) delete next.statusLine;
  return JSON.stringify(next) === JSON.stringify(settings) ? null : next;
}

/** Drops `rel` and its parents below `stopRel` while they are empty (one folder per skill). */
async function removeEmptyFolders(rootDir: string, rel: string, stopRel: string): Promise<void> {
  for (let dir = rel; dir.startsWith(`${stopRel}/`); dir = path.posix.dirname(dir)) {
    try {
      await rmdir(resolveContained(rootDir, dir));
    } catch {
      return;
    }
  }
}

async function removeAdapters(rootDir: string, keep: readonly string[], files: HarnessFiles) {
  const result: HarnessRemoveResult = { removed: [], kept: [] };
  const ledger = await loadManagedHashLedger(rootDir);
  const recorded = Object.keys(ledger.hashes).filter((rel) =>
    rel.startsWith(`${files.commandsDirRel}/`),
  );
  for (const rel of recorded.sort()) {
    if (coversPath(keep, rel)) continue;
    const abs = resolveContained(rootDir, rel);
    if (!(await isRealWriteTargetContained(rootDir, abs))) {
      result.kept.push(rel);
      continue;
    }
    const content = await readFile(abs, "utf8").catch(() => null);
    if (content === null || !content.includes(files.adapterMarker)) continue;
    if (contentHash(content) !== ledger.hashes[rel]) {
      result.kept.push(rel);
      continue;
    }
    await rm(abs);
    await removeEmptyFolders(rootDir, path.posix.dirname(rel), files.commandsDirRel);
    delete ledger.hashes[rel];
    result.removed.push(rel);
  }
  if (result.removed.length > 0) await saveManagedHashLedger(rootDir, ledger);
  return result;
}

async function removeSettings(
  rootDir: string,
  { settingsRel, ledgerRel, hookMarkers }: HarnessFiles,
): Promise<HarnessRemoveResult> {
  const abs = resolveContained(rootDir, settingsRel);
  const ledgerAbs = resolveContained(rootDir, ledgerRel);
  for (const [rel, target] of [
    [settingsRel, abs],
    [ledgerRel, ledgerAbs],
  ] as const) {
    if (!(await isRealWriteTargetContained(rootDir, target))) return { removed: [], kept: [rel] };
  }

  const raw = await readFile(abs, "utf8").catch(() => null);
  const removed: string[] = [];
  if (raw !== null) {
    let settings: JsonObject | null = null;
    try {
      settings = asObject(JSON.parse(raw));
    } catch {
      // unparseable: reported as kept below
    }
    if (!settings) return { removed: [], kept: [settingsRel] };
    const next = stripKitSettings(
      settings,
      await loadClaudeSettingsLedger(rootDir, ledgerRel),
      hookMarkers,
    );
    if (next) {
      if (Object.keys(next).length === 0) await rm(abs);
      else await replaceFile(abs, `${JSON.stringify(next, null, 2)}\n`);
      removed.push(settingsRel);
    }
  }
  const hadLedger = await readFile(ledgerAbs, "utf8").then(
    () => true,
    () => false,
  );
  if (hadLedger) {
    await rm(ledgerAbs);
    removed.push(ledgerRel);
  }
  return { removed, kept: [] };
}

export async function removeHarnessFiles(
  rootDir: string,
  keep: readonly string[],
  files: HarnessFiles,
): Promise<HarnessRemoveResult> {
  const adapters = await removeAdapters(rootDir, keep, files);
  if (coversPath(keep, files.settingsRel)) return adapters;
  const settings = await removeSettings(rootDir, files);
  return {
    removed: [...adapters.removed, ...settings.removed],
    kept: [...adapters.kept, ...settings.kept],
  };
}

export function removeClaude(
  rootDir: string,
  keep: readonly string[],
): Promise<HarnessRemoveResult> {
  return removeHarnessFiles(rootDir, keep, CLAUDE_FILES);
}
