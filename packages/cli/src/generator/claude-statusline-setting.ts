/**
 * Kit `statusLine` in project `.claude/settings.json` (ADR
 * 2026-08-13_claude-cli-kit-load-bootstrap.md, Amend 2026-12-20 point 3,
 * Accepted 2026-12-21): written only by `install --claude-statusline` /
 * `update --claude-statusline`, never on Claude Code detection or `--claude`.
 *
 * `statusLine` is a scalar setting: the highest settings level that sets it
 * wins and nothing merges across levels (claimed, code.claude.com/docs/en/statusline
 * and /settings). So the hook-style marker merge (append beside the
 * operator's entries) does not apply. The rules here:
 *
 *   - Skip with a one-line chain hint when the project, local
 *     (`.claude/settings.local.json`) or user (`~/.claude/settings.json`)
 *     settings already set `statusLine`, or when one of them cannot be
 *     parsed (never guess at a file we cannot read).
 *   - Kit ownership is an exact match on the generated command, not a
 *     substring: an operator command that chains `agent-kit statusline` is
 *     the operator's and is never touched.
 *   - A kit-owned entry that drifted (refreshInterval, padding) is replaced
 *     with the current one; anything else in the file is left as is.
 *   - The written command is recorded in the grow-only settings ledger
 *     (`statusLineWritten`). The flag is an explicit request, so it writes
 *     again even after a ledger-recorded deletion; without the flag `update`
 *     only reports drift.
 *
 * `refreshInterval` (seconds, minimum 1; claimed, same docs) is set because
 * gate and held states change without an assistant message.
 */
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isRealWriteTargetContained, resolveContained } from "../lifecycle/paths.js";
import { ensureDir } from "../utils/fs.js";
import { CLAUDE_SETTINGS_REL } from "./claude-session-start-hook.js";
import {
  CLAUDE_SETTINGS_LEDGER_REL,
  type ClaudeSettingsLedger,
  ClaudeSettingsLedgerSymlinkError,
  loadClaudeSettingsLedger,
  saveClaudeSettingsLedger,
} from "./claude-settings-ledger.js";

export const CLAUDE_SETTINGS_LOCAL_REL = ".claude/settings.local.json";
export const KIT_STATUSLINE_COMMAND = "agent-kit statusline";
/** Seconds between repaints while the session is idle. */
export const KIT_STATUSLINE_REFRESH_SECONDS = 5;
/** Install/update flag that writes the kit statusLine. */
export const CLAUDE_STATUSLINE_FLAG = "--claude-statusline";

export interface KitStatusLineEntry {
  type: "command";
  command: string;
  refreshInterval: number;
}

export function buildKitStatusLineEntry(): KitStatusLineEntry {
  return {
    type: "command",
    command: KIT_STATUSLINE_COMMAND,
    refreshInterval: KIT_STATUSLINE_REFRESH_SECONDS,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when `value` is a statusLine whose command is exactly the kit command. */
export function isKitStatusLine(value: unknown): boolean {
  return isPlainObject(value) && value.command === KIT_STATUSLINE_COMMAND;
}

export type StatusLineLevel = "project" | "local" | "user";

/** Raw text of each settings level (null: file absent). */
export interface StatusLineLevels {
  project: string | null;
  local: string | null;
  user: string | null;
}

export type StatusLineMergeResult =
  | { status: "applied" | "refreshed" | "unchanged"; content: string }
  | { status: "skipped-existing"; level: StatusLineLevel }
  | { status: "skipped-unparseable"; level: StatusLineLevel };

type Parsed =
  | { kind: "absent" }
  | { kind: "invalid" }
  | { kind: "ok"; root: Record<string, unknown> };

function parseLevel(raw: string | null): Parsed {
  if (raw === null || raw.trim() === "")
    return raw === null ? { kind: "absent" } : { kind: "ok", root: {} };
  try {
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? { kind: "ok", root: parsed } : { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}

/**
 * Pure merge of the kit statusLine into the project settings text. Order:
 * any unparseable level skips; a project statusLine that is the kit's is
 * refreshed or left unchanged (hooks-health reports one a higher level
 * shadows); any other statusLine at any level skips a new write.
 */
export function mergeKitStatusLine(levels: StatusLineLevels): StatusLineMergeResult {
  const parsed: Record<StatusLineLevel, Parsed> = {
    project: parseLevel(levels.project),
    local: parseLevel(levels.local),
    user: parseLevel(levels.user),
  };
  const order: StatusLineLevel[] = ["project", "local", "user"];
  for (const level of order) {
    if (parsed[level].kind === "invalid") return { status: "skipped-unparseable", level };
  }
  const project = parsed.project.kind === "ok" ? { ...parsed.project.root } : {};
  const entry = buildKitStatusLineEntry();
  const projectHas = project.statusLine !== undefined;
  if (projectHas) {
    if (!isKitStatusLine(project.statusLine))
      return { status: "skipped-existing", level: "project" };
    // Already the kit's (written under an earlier flag): keep it current.
    if (JSON.stringify(project.statusLine) === JSON.stringify(entry)) {
      return { status: "unchanged", content: levels.project ?? "" };
    }
    project.statusLine = entry;
    return { status: "refreshed", content: `${JSON.stringify(project, null, 2)}\n` };
  }
  for (const level of ["local", "user"] as const) {
    const p = parsed[level];
    if (p.kind === "ok" && p.root.statusLine !== undefined) {
      return { status: "skipped-existing", level };
    }
  }
  project.statusLine = entry;
  return { status: "applied", content: `${JSON.stringify(project, null, 2)}\n` };
}

const LEVEL_FILE: Record<StatusLineLevel, string> = {
  project: CLAUDE_SETTINGS_REL,
  local: CLAUDE_SETTINGS_LOCAL_REL,
  user: "~/.claude/settings.json",
};

/** The one line printed when the write is skipped: where, and how to chain. */
export function formatStatusLineSkip(
  status: "skipped-existing" | "skipped-unparseable",
  level: StatusLineLevel,
): string {
  const file = LEVEL_FILE[level];
  if (status === "skipped-unparseable") {
    return `Claude statusLine not written: ${file} is not valid JSON, so Agent Kit cannot tell whether it sets statusLine. Fix the file and re-run, or call \`${KIT_STATUSLINE_COMMAND}\` from your own statusLine command.`;
  }
  return `Claude statusLine not written: ${file} already sets statusLine (left untouched). To chain, have that command also run \`${KIT_STATUSLINE_COMMAND}\` with the same stdin.`;
}

/** User settings file: `$CLAUDE_CONFIG_DIR/settings.json`, else `~/.claude/settings.json`. */
export function userClaudeSettingsPath(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string {
  const dir = env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude");
  return path.join(dir, "settings.json");
}

async function readOrNull(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

export interface WriteKitStatusLineOptions {
  /** User settings path (tests inject one; default `userClaudeSettingsPath()`). */
  userSettingsPath?: string;
}

export interface WriteKitStatusLineResult {
  relativePath: string;
  status:
    | "applied"
    | "refreshed"
    | "unchanged"
    | "skipped-existing"
    | "skipped-unparseable"
    | "skipped-symlink";
  /** Set on a skip: the one-line chain hint. */
  message?: string;
  /** Ledger path, set when this call created or grew the ledger file. */
  ledgerPath?: string;
}

/** Write (or refresh) the kit statusLine in project `.claude/settings.json`. */
export async function writeKitStatusLine(
  rootDir: string,
  opts: WriteKitStatusLineOptions = {},
): Promise<WriteKitStatusLineResult> {
  const relativePath = CLAUDE_SETTINGS_REL;
  const abs = resolveContained(rootDir, CLAUDE_SETTINGS_REL);
  if (!(await isRealWriteTargetContained(rootDir, abs))) {
    return { relativePath, status: "skipped-symlink" };
  }
  let ledger: ClaudeSettingsLedger | null;
  try {
    ledger = await loadClaudeSettingsLedger(rootDir);
  } catch (err) {
    if (err instanceof ClaudeSettingsLedgerSymlinkError) {
      return { relativePath, status: "skipped-symlink" };
    }
    throw err;
  }
  const merged = mergeKitStatusLine({
    project: await readOrNull(abs),
    local: await readOrNull(resolveContained(rootDir, CLAUDE_SETTINGS_LOCAL_REL)),
    user: await readOrNull(opts.userSettingsPath ?? userClaudeSettingsPath()),
  });
  if (merged.status === "skipped-existing" || merged.status === "skipped-unparseable") {
    return {
      relativePath,
      status: merged.status,
      message: formatStatusLineSkip(merged.status, merged.level),
    };
  }
  if (merged.status !== "unchanged") {
    await ensureDir(path.dirname(abs));
    await writeFile(abs, merged.content, "utf8");
  }
  const result: WriteKitStatusLineResult = { relativePath, status: merged.status };
  if (!ledger?.statusLineWritten.includes(KIT_STATUSLINE_COMMAND)) {
    // Explicit flag = operator authority: a malformed ledger is replaced.
    await saveClaudeSettingsLedger(
      rootDir,
      { statusLineWritten: [KIT_STATUSLINE_COMMAND] },
      { overwriteInvalid: true },
    );
    result.ledgerPath = CLAUDE_SETTINGS_LEDGER_REL;
  }
  return result;
}

/**
 * Read-only drift for `update` without the flag: the project file holds the
 * kit statusLine but not the current entry. Null when absent, current,
 * operator-owned, unparseable or behind a symlink.
 */
export async function planKitStatusLineDrift(rootDir: string): Promise<string | null> {
  const abs = resolveContained(rootDir, CLAUDE_SETTINGS_REL);
  if (!(await isRealWriteTargetContained(rootDir, abs))) return null;
  const parsed = parseLevel(await readOrNull(abs));
  if (parsed.kind !== "ok" || !isKitStatusLine(parsed.root.statusLine)) return null;
  if (JSON.stringify(parsed.root.statusLine) === JSON.stringify(buildKitStatusLineEntry())) {
    return null;
  }
  return `Claude statusLine drift in ${CLAUDE_SETTINGS_REL}: the kit entry differs from ${JSON.stringify(buildKitStatusLineEntry())}; update did not write it. Apply with: agent-kit update ${CLAUDE_STATUSLINE_FLAG}`;
}

/** One operator line for a write result; `warn` for every skip. */
export function describeKitStatusLineResult(result: WriteKitStatusLineResult): {
  warn: boolean;
  line: string;
} {
  if (result.status === "skipped-symlink") {
    return {
      warn: true,
      line: `Claude statusLine not written: ${CLAUDE_SETTINGS_REL}, .claude/ or the ledger resolves outside the project (symlink).`,
    };
  }
  if (result.message) return { warn: true, line: result.message };
  return { warn: false, line: `Claude statusLine ${result.status}: ${result.relativePath}` };
}
