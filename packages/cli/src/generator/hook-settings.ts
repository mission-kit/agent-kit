/**
 * The kit's hooks in a JSON settings file of a coding agent that takes the hook shape of
 * Claude Code (`hooks.<event>[].hooks[]`): Qwen Code and Codex. The ledger rules and the group
 * merge are those of `claude-session-start-hook.ts`. Differences:
 *   - no permission rows: the guard is a hook that runs only after the person approves it, so
 *     nothing may rely on it;
 *   - a group is refreshed entry by entry, so a hook the user put beside the kit's stays;
 *   - a file that is not plain JSON is left as it is.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { isRealWriteTargetContained, resolveContained } from "../lifecycle/paths.js";
import { ensureDir, replaceFile } from "../utils/fs.js";
import {
  type ClaudeLedgerAdditions,
  groupHasMarker,
  type HookGroup,
  isPlainObject,
  ledgerGrows,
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

/** One hook group of the kit. `marker` is in its command and identifies it. */
export interface KitHookGroup {
  event: string;
  marker: string;
  group: HookGroup;
}

/** The settings file of one coding agent. */
export interface HookSettingsSpec {
  settingsRel: string;
  ledgerRel: string;
  markers: readonly string[];
  groups(): KitHookGroup[];
  /** Key of the kit's entry that the agent itself writes: a refresh keeps its value. */
  keepKey?: string;
}

/** Like `upsertMarkedGroup`, but touches only the kit's entry of a group. */
function upsertMarkedEntry(
  arr: unknown[],
  group: HookGroup,
  marker: string,
  keepKey: string | undefined,
): UpsertGroupStatus {
  const index = arr.findIndex((g) => groupHasMarker(g, marker));
  if (index === -1) {
    arr.push(group);
    return "applied";
  }
  const current = arr[index] as HookGroup;
  const [kitEntry] = group.hooks as Array<Record<string, unknown>>;
  const hooks = (current.hooks as unknown[]).map((hook) => {
    if (!groupHasMarker({ hooks: [hook] }, marker)) return hook;
    const kept = keepKey === undefined ? undefined : (hook as Record<string, unknown>)[keepKey];
    return { ...kitEntry, ...(keepKey && kept !== undefined ? { [keepKey]: kept } : {}) };
  });
  // The matcher of a group the user shares stays theirs.
  const next = hooks.length > 1 ? { ...current, hooks } : { ...current, ...group, hooks };
  if (JSON.stringify(next) === JSON.stringify(current)) return "unchanged";
  arr[index] = next;
  return "refreshed";
}

export interface HookSettingsMerge {
  /** Null when the file is not something the kit can merge into. */
  content: string | null;
  status: UpsertGroupStatus | "unavailable";
  additions: ClaudeLedgerAdditions;
  /** Kit hooks missing from the file with no ledger to say whether the user deleted them. */
  pending: ClaudeHookEntryRecord[];
}

/** Pure merge of the kit's hooks into the settings text (null when there is no file yet). */
export function mergeHookSettings(
  spec: HookSettingsSpec,
  existingRaw: string | null,
  {
    ledger = null,
    authorized = true,
  }: { ledger?: ClaudeSettingsLedger | null; authorized?: boolean } = {},
): HookSettingsMerge {
  const additions: ClaudeLedgerAdditions = {
    denyRowsWritten: [],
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
  for (const { event, marker, group } of spec.groups()) {
    const current = hooks[event] ?? [];
    if (!Array.isArray(current)) return unavailable;
    const arr = [...current];
    const result = upsertLedgerAwareGroup(
      { arr, group, event, marker },
      { ledger, authorized },
      additions,
      { hookEntries: pending },
      (list, next, mark) => upsertMarkedEntry(list, next, mark, spec.keepKey),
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

/** The kit's hooks as JSON to paste by hand. */
export function hookSettingsJson(spec: HookSettingsSpec): string {
  const hooks = Object.fromEntries(spec.groups().map(({ event, group }) => [event, [group]]));
  return JSON.stringify({ hooks }, null, 2);
}

export interface WriteHookSettingsResult {
  /** `skipped-symlink`: the file, its folder or the ledger resolves outside the project. */
  status: UpsertGroupStatus | "unavailable" | "skipped-symlink";
  /** Files this call created or changed. */
  written: string[];
}

type LoadedSettings = { raw: string | null; ledger: ClaudeSettingsLedger | null };

/** The settings text and the ledger; null when a symlink takes either outside the project. */
async function load(
  rootDir: string,
  { settingsRel, ledgerRel }: HookSettingsSpec,
): Promise<LoadedSettings | "unreadable" | null> {
  const abs = resolveContained(rootDir, settingsRel);
  if (!(await isRealWriteTargetContained(rootDir, abs))) return null;
  let ledger: ClaudeSettingsLedger | null;
  try {
    ledger = await loadClaudeSettingsLedger(rootDir, ledgerRel);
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

export async function writeHookSettings(
  rootDir: string,
  spec: HookSettingsSpec,
): Promise<WriteHookSettingsResult> {
  const loaded = await load(rootDir, spec);
  if (loaded === null) return { status: "skipped-symlink", written: [] };
  if (loaded === "unreadable") return { status: "unavailable", written: [] };
  const { raw, ledger } = loaded;
  const merged = mergeHookSettings(spec, raw, { ledger });
  if (merged.status === "unavailable") return { status: "unavailable", written: [] };

  const written: string[] = [];
  if (merged.status !== "unchanged" && merged.content !== null) {
    const abs = resolveContained(rootDir, spec.settingsRel);
    await ensureDir(path.dirname(abs));
    await replaceFile(abs, merged.content);
    written.push(spec.settingsRel);
  }
  if (ledgerGrows(ledger, merged.additions)) {
    await saveClaudeSettingsLedger(rootDir, merged.additions, {
      overwriteInvalid: true,
      ledgerRel: spec.ledgerRel,
    });
    written.push(spec.ledgerRel);
  }
  return { status: merged.status, written };
}

/**
 * Read-only: true when a write would change the kit's hooks in a settings file that has at
 * least one of them. A hook the ledger says the user deleted is not drift.
 */
export async function hookSettingsDrifted(
  rootDir: string,
  spec: HookSettingsSpec,
): Promise<boolean> {
  const loaded = await load(rootDir, spec);
  if (loaded === null || loaded === "unreadable" || loaded.raw === null) return false;
  const { raw, ledger } = loaded;
  if (!spec.markers.some((marker) => raw.includes(marker))) return false;
  const { status, pending } = mergeHookSettings(spec, raw, { ledger, authorized: false });
  return status === "applied" || status === "refreshed" || pending.length > 0;
}
