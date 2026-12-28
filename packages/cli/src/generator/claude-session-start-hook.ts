/**
 * Claude Code SessionStart hook delivery: idempotent JSON merge into
 * `.claude/settings.json`. Written when Claude Code is detected or `--claude`
 * is passed (`harness/claude-detect.ts`); this module has no gate of its own.
 *
 * Decision (ADR 2026-08-13_claude-cli-kit-load-bootstrap.md, amended
 * 2026-08-21; Phase 3 of claude-code-consumer-adapters.plan.md): merge with
 * a marker, not skip-if-exists. Two live-docs facts ruled the other two
 * options out:
 *
 *   - `.claude/settings.local.json` is routinely auto-created by Claude Code
 *     itself the first time a user approves a permission prompt ("Claude
 *     Code also saves permanent 'don't ask again' permission approvals...
 *     to this file", code.claude.com/docs/en/settings). A skip-if-exists
 *     write there would silently no-op for most real users, the same
 *     footgun ruled out for the shared file by this plan's own constraint.
 *     It is also conventionally gitignored, so it would not ship as a team
 *     default the way the rest of consumer L0 does.
 *   - Claude Code hooks *merge* across settings files rather than shadow
 *     ("Hook entries merge across settings levels rather than replacing
 *     each other" / "If you define the same handler in more than one
 *     settings file, it runs once", same docs page). Writing into the
 *     shared, version-controlled `.claude/settings.json` cannot silently
 *     lose a user's other hooks: the merge here touches only
 *     `hooks.SessionStart`, appends alongside whatever is already there,
 *     and a marker substring in the generated `command` (not a hash ledger:
 *     this is one generated JSON object, not markdown a consumer is
 *     expected to hand-tune) makes re-runs idempotent and the entry
 *     removable.
 *
 * Same merge also unions INTERACTIVE_DENY_RULES (claude-permissions.ts) into
 * `permissions.deny`: kit rows are added once, user rows are never removed or
 * reordered, and the headless-only rows (`ALLOW_MAIN_PUSH=`, promote skills) never
 * land here so attended /git-prod keeps working. No allow row is written; the merge
 * allow rows an earlier version wrote (RETIRED_MERGE_ALLOW_RULES) are removed when the
 * ledger records them.
 *
 * The one case merge cannot handle safely — existing `.claude/settings.json`
 * that is not valid JSON — degrades to `print-instructions` (`unavailable`
 * status): never guess at repairing a file we cannot parse, but never go
 * silent either.
 *
 * Command line: resolution reuses the existing L0-installed
 * `.cursor/hooks/agent/resolve-agent-kit.sh` (`HOOK_BIN` variables ->
 * `node_modules/.bin` -> factory `packages/cli/dist` -> PATH; lifecycle/kit-bin.ts),
 * addressed via Claude Code's `${CLAUDE_PROJECT_DIR}` placeholder so the
 * command resolves correctly regardless of session cwd or worktree (live
 * docs: "${CLAUDE_PROJECT_DIR}: the project root where the session
 * started... stays put" even inside a worktree). No new `.claude/hooks/`
 * script is generated — the ADR amendment sanctions "a thin shell-out from
 * settings.json", not a new script surface, and this reuses a script that
 * already ships as part of unconditional L0. The hook-private
 * `_AGENT_KIT_HOOK_ROOT` is set first because under `sh -c` the resolver's
 * `$0` is the shell, not the script (a user's exported `AGENT_KIT_ROOT` is
 * not read, so it cannot redirect the Cursor adapters).
 *
 * Fail-open: once the CLI answers, `run_agent_kit` exits with its status (the
 * older resolver's `exec` replaced the shell the same way), so the trailing
 * `printf` degraded-mode diagnostic only runs when resolution fails or
 * `run_agent_kit` returns non-zero: node missing for a dist-only CLI, or a CLI
 * that exited non-zero with no stdout (a mise shim with no agent-kit for the
 * active Node). The `printf` then appends the resolver's reason, which names the
 * resolved path, and the command's own exit status is 0.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { isRealWriteTargetContained, resolveContained } from "../lifecycle/paths.js";
import { STAGING_MERGE_REMOVED_LINES } from "../readiness/staging-merge-route.js";
import { ensureDir, replaceFile } from "../utils/fs.js";
import { KIT_PATHS } from "../utils/kit-paths.js";
import {
  INTERACTIVE_DENY_RULES,
  isMergeAllowRow,
  RETIRED_MERGE_ALLOW_RULES,
} from "./claude-permissions.js";
import {
  CLAUDE_SETTINGS_LEDGER_REL,
  type ClaudeHookEntryRecord,
  type ClaudeSettingsLedger,
  ClaudeSettingsLedgerSymlinkError,
  loadClaudeSettingsLedger,
  saveClaudeSettingsLedger,
} from "./claude-settings-ledger.js";

export const CLAUDE_SETTINGS_REL = ".claude/settings.json";
export const RESOLVE_AGENT_KIT_REL = `${KIT_PATHS.kit.hooksAgent}/resolve-agent-kit.sh`;

/** Present in every kit-generated SessionStart command; identifies the kit-owned entry for merge/idempotency/removal. */
export const SESSION_START_HOOK_MARKER = "hook session-start --format claude";

export const SESSION_START_DEGRADED_TEXT =
  "Agent Kit hooks are running in degraded fail-open mode: the agent-kit CLI could not be resolved (checked AGENT_KIT_HOOK_BIN, node_modules/.bin/agent-kit, PATH), it resolved to a node script and node is not on PATH, or it ran and exited non-zero with no output (a mise or asdf shim does this when the Node version active in this workspace has no agent-kit installed). Slash command adapters still work; session-context injection and the Bash shell guard are inactive. Fix: install the CLI (npm i -D @dadado/agent-kit-cli, or npm i -g @dadado/agent-kit-cli then mise reshim under mise), put node on PATH, or set AGENT_KIT_HOOK_BIN.";

/** A hook command of one coding agent. */
export interface HookCommandSpec {
  /** Variable the agent sets to the project folder. */
  projectDirVar: string;
  /** CLI arguments; also the marker that identifies the entry as the kit's. */
  marker: string;
  /**
   * The agent runs the command with `sh`. In a POSIX shell a `.` that cannot open its file ends
   * the shell (exit 2 in dash, which Claude Code reads as "block this tool call"), so a
   * repository without the resolver needs `command .` to reach the fallback.
   */
  posixSh?: boolean;
}

/** Resolve the CLI and run `marker` with it. Continues after `;` only when no CLI answered. */
function resolveAndRun({ projectDirVar, marker, posixSh }: HookCommandSpec, clear = ""): string {
  const source = posixSh ? "command ." : ".";
  // run_agent_kit quotes args (repo paths with spaces); an older resolver lacks it.
  const run = `{ if command -v run_agent_kit >/dev/null 2>&1; then run_agent_kit ${marker}; else exec $AGENT_KIT_RESOLVED ${marker}; fi; }`;
  return `_AGENT_KIT_HOOK_ROOT="\${${projectDirVar}}"; ${clear}${source} "\${${projectDirVar}}/${RESOLVE_AGENT_KIT_REL}" 2>/dev/null && resolve_agent_kit && ${run};`;
}

/** SessionStart command that prints `degradedText` when no CLI answers. */
export function buildContextHookCommand(spec: HookCommandSpec, degradedText: string): string {
  // AGENT_KIT_RUN_FAILURE is cleared first so only this run's resolver reason is printed.
  return `${resolveAndRun(spec, "AGENT_KIT_RUN_FAILURE=; ")} printf '%s%s' ${shellSingleQuote(degradedText)} "\${AGENT_KIT_RUN_FAILURE:+ Cause: $AGENT_KIT_RUN_FAILURE.}"`;
}

/** Pre-tool command: prints nothing when no CLI answers (see `buildGuardShellHookCommand`). */
export function buildGuardHookCommand(spec: HookCommandSpec): string {
  return `${resolveAndRun(spec)} :`;
}

const CLAUDE_PROJECT_DIR_VAR = "CLAUDE_PROJECT_DIR";

export function buildSessionStartHookCommand(): string {
  return buildContextHookCommand(
    { projectDirVar: CLAUDE_PROJECT_DIR_VAR, marker: SESSION_START_HOOK_MARKER, posixSh: true },
    SESSION_START_DEGRADED_TEXT,
  );
}

/** Present in every kit-generated PreToolUse(Bash) command; identifies the kit-owned group for merge/idempotency. */
export const GUARD_SHELL_HOOK_MARKER = "guard shell --format claude";

/**
 * PreToolUse command: same resolver chain as SessionStart, but NO trailing
 * degraded-text `printf`: PreToolUse stdout must be at most one JSON object and
 * the hook never answers `allow` (ADR 2026-08-13, Amend 2026-09-27), so
 * fail-open here means empty stdout and exit 0; the SessionStart text carries
 * the notice. `run_agent_kit` exits with the CLI's status once the CLI answered,
 * so the trailing `:` only runs when resolution fails or `run_agent_kit` returns
 * non-zero (node missing, or a CLI that exited non-zero with no stdout), and
 * forces exit 0 there.
 */
export function buildGuardShellHookCommand(): string {
  return buildGuardHookCommand({
    projectDirVar: CLAUDE_PROJECT_DIR_VAR,
    marker: GUARD_SHELL_HOOK_MARKER,
    posixSh: true,
  });
}

export interface ClaudeGuardShellHookEntry {
  type: "command";
  command: string;
  timeout: number;
}

export function buildGuardShellHookEntry(): ClaudeGuardShellHookEntry {
  return { type: "command", command: buildGuardShellHookCommand(), timeout: 10 };
}

export function shellSingleQuote(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`;
}

export interface ClaudeSessionStartHookEntry {
  type: "command";
  command: string;
  timeout: number;
  statusMessage: string;
}

export function buildSessionStartHookEntry(): ClaudeSessionStartHookEntry {
  return {
    type: "command",
    command: buildSessionStartHookCommand(),
    timeout: 15,
    statusMessage: "Loading Agent Kit session context",
  };
}

export interface HookGroup {
  hooks?: unknown;
  [key: string]: unknown;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when a hook-group's `hooks[]` contains an entry whose command carries the kit marker. */
export function groupHasMarker(group: unknown, marker: string): boolean {
  if (!isPlainObject(group) || !Array.isArray(group.hooks)) return false;
  return group.hooks.some(
    (h) => isPlainObject(h) && typeof h.command === "string" && h.command.includes(marker),
  );
}

export type UpsertGroupStatus = "applied" | "unchanged" | "refreshed";

/**
 * Upsert `group` into `arr` in place: append when no group carries `marker`,
 * replace the marked group when it drifted, leave it alone when identical.
 */
export function upsertMarkedGroup(
  arr: unknown[],
  group: HookGroup,
  marker: string,
): UpsertGroupStatus {
  const existingIndex = arr.findIndex((g) => groupHasMarker(g, marker));
  if (existingIndex === -1) {
    arr.push(group);
    return "applied";
  }
  if (JSON.stringify(arr[existingIndex]) === JSON.stringify(group)) return "unchanged";
  arr[existingIndex] = group;
  return "refreshed";
}

export type SessionStartHookStatus = "applied" | "unchanged" | "refreshed" | "unavailable";

export interface SessionStartHookMergeResult {
  content: string | null;
  status: SessionStartHookStatus;
  /** Only set on "unavailable": what to tell the operator to paste by hand. */
  instructions?: string;
  /** Kit rows/entries missing with no ledger to say whether the operator deleted them; not added (unauthorized). */
  pending?: ClaudeSettingsPending;
  /** What the ledger must absorb after a successful write (union). */
  ledgerAdditions?: ClaudeLedgerAdditions;
}

export interface ClaudeSettingsPending {
  denyRows: string[];
  hookEntries: ClaudeHookEntryRecord[];
}

export interface ClaudeLedgerAdditions {
  denyRowsWritten: string[];
  hookEntriesWritten: ClaudeHookEntryRecord[];
}

export interface SettingsMergeOptions {
  /** Stored ledger, or null when absent/malformed. Default: null. */
  ledger?: ClaudeSettingsLedger | null;
  /** install --claude authority: ambiguous (no-ledger) missing rows/entries are added. Default: true. */
  authorized?: boolean;
}

export const SESSION_START_EVENT = "SessionStart";
export const PRE_TOOL_USE_EVENT = "PreToolUse";

/** One hook group the kit wants in a settings file, with the entries already there. */
export interface LedgerAwareGroup {
  arr: unknown[];
  group: HookGroup;
  event: string;
  marker: string;
}

/**
 * Add or refresh one kit hook group in place and record what happened in `additions` or
 * `pending`. A group the ledger says the kit wrote and that is gone was deleted by the user
 * and stays out.
 */
export function upsertLedgerAwareGroup(
  g: LedgerAwareGroup,
  { ledger, authorized }: { ledger: ClaudeSettingsLedger | null; authorized: boolean },
  additions: Pick<ClaudeLedgerAdditions, "hookEntriesWritten">,
  pending: Pick<ClaudeSettingsPending, "hookEntries">,
  upsert: typeof upsertMarkedGroup = upsertMarkedGroup,
): UpsertGroupStatus {
  const record = { event: g.event, marker: g.marker };
  if (g.arr.some((x) => groupHasMarker(x, g.marker))) {
    additions.hookEntriesWritten.push(record);
    return upsert(g.arr, g.group, g.marker);
  }
  // Marker absent: the operator deleted it (ledger says the kit wrote it), or it was never written.
  if (ledger?.hookEntriesWritten.some((h) => h.event === g.event && h.marker === g.marker)) {
    return "unchanged";
  }
  if (ledger === null && !authorized) {
    pending.hookEntries.push(record);
    return "unchanged";
  }
  additions.hookEntriesWritten.push(record);
  return upsert(g.arr, g.group, g.marker);
}

/**
 * Pure merge: given the existing `.claude/settings.json` text (or null when
 * the file does not exist yet), return the next file content. Touches only
 * `hooks.SessionStart`, the kit `hooks.PreToolUse` Bash group,
 * `permissions.deny` (union) and the ledger-recorded merge rows in
 * `permissions.allow` (removed); never touches other SessionStart hook groups or
 * deny/allow entries of the user.
 */
export function mergeSessionStartHookIntoSettings(
  existingRaw: string | null,
  opts: SettingsMergeOptions = {},
): SessionStartHookMergeResult {
  const ledger = opts.ledger ?? null;
  const authorized = opts.authorized ?? true;
  const entry = buildSessionStartHookEntry();
  const newGroup: HookGroup = { hooks: [entry] };

  let root: Record<string, unknown> = {};
  if (existingRaw !== null && existingRaw.trim() !== "") {
    try {
      const parsed = JSON.parse(existingRaw);
      if (!isPlainObject(parsed)) throw new Error("root is not an object");
      root = parsed;
    } catch {
      return {
        content: null,
        status: "unavailable",
        instructions: instructionsBlock(entry),
      };
    }
  }

  const pending: ClaudeSettingsPending = { denyRows: [], hookEntries: [] };
  const additions: ClaudeLedgerAdditions = {
    denyRowsWritten: [],
    hookEntriesWritten: [],
  };

  const hooks = isPlainObject(root.hooks) ? { ...root.hooks } : {};
  const sessionStart = Array.isArray(hooks.SessionStart) ? [...hooks.SessionStart] : [];
  const preToolUse = Array.isArray(hooks.PreToolUse) ? [...hooks.PreToolUse] : [];

  const groups: LedgerAwareGroup[] = [
    {
      arr: sessionStart,
      group: newGroup,
      event: SESSION_START_EVENT,
      marker: SESSION_START_HOOK_MARKER,
    },
    {
      arr: preToolUse,
      group: { matcher: "Bash", hooks: [buildGuardShellHookEntry()] },
      event: PRE_TOOL_USE_EVENT,
      marker: GUARD_SHELL_HOOK_MARKER,
    },
  ];
  const upserts = groups.map((g) =>
    upsertLedgerAwareGroup(g, { ledger, authorized }, additions, pending),
  );
  hooks.SessionStart = sessionStart;
  hooks.PreToolUse = preToolUse;
  root.hooks = hooks;

  const status = upserts.reduce<UpsertGroupStatus>(
    (acc, next, i) => (i === 0 ? next : combineStatus(acc, next)),
    "unchanged",
  );
  const denyAdded = mergeKitDenyRows(root, { ledger, authorized }, pending, additions);
  const allowRemoved = authorized && removeRetiredAllowRows(root, ledger);
  const finalStatus: UpsertGroupStatus =
    (denyAdded || allowRemoved) && status === "unchanged" ? "refreshed" : status;

  return {
    content: `${JSON.stringify(root, null, 2)}\n`,
    status: finalStatus,
    pending,
    ledgerAdditions: additions,
  };
}

/** Retired merge allow rows the ledger records as kit-written; a row it does not list is the user's. */
function retiredRowsInLedger(ledger: ClaudeSettingsLedger | null): string[] {
  return RETIRED_MERGE_ALLOW_RULES.filter((row) => ledger?.allowRowsWritten.includes(row));
}

/** Remove the ledger-recorded merge allow rows from `root` in place. Returns true when one was there. */
function removeRetiredAllowRows(
  root: Record<string, unknown>,
  ledger: ClaudeSettingsLedger | null,
): boolean {
  const permissions = isPlainObject(root.permissions) ? root.permissions : null;
  if (!permissions || !Array.isArray(permissions.allow)) return false;
  const retired = new Set<unknown>(retiredRowsInLedger(ledger));
  const allow = permissions.allow.filter((row) => !retired.has(row));
  if (allow.length === permissions.allow.length) return false;
  root.permissions = { ...permissions, allow };
  return true;
}

/** SessionStart status leads; a changed guard group on an otherwise unchanged file is a refresh. */
function combineStatus(a: UpsertGroupStatus, b: UpsertGroupStatus): UpsertGroupStatus {
  return a === "unchanged" && b !== "unchanged" ? "refreshed" : a;
}

/**
 * Ledger-aware union of the kit deny rows into `root.permissions.deny` in place.
 * toAdd = kit rows - present - ledger rows (appended; user rows never reordered or
 * removed). Without a ledger a missing row is ambiguous: added only when authorized,
 * else recorded in `pending`. Present kit rows are seeded into the ledger additions.
 * Returns true when a rule was added. A non-object `permissions` or non-array list is
 * left alone (never guess at repairing user settings).
 */
function mergeKitDenyRows(
  root: Record<string, unknown>,
  ctx: { ledger: ClaudeSettingsLedger | null; authorized: boolean },
  pending: ClaudeSettingsPending,
  additions: ClaudeLedgerAdditions,
): boolean {
  if (root.permissions !== undefined && !isPlainObject(root.permissions)) return false;
  const permissions = isPlainObject(root.permissions) ? { ...root.permissions } : {};
  if (permissions.deny !== undefined && !Array.isArray(permissions.deny)) return false;
  const list: unknown[] = Array.isArray(permissions.deny) ? [...permissions.deny] : [];
  const ledgerRows = new Set(ctx.ledger?.denyRowsWritten ?? []);
  for (const rule of INTERACTIVE_DENY_RULES) {
    if (list.includes(rule)) additions.denyRowsWritten.push(rule);
  }
  const missing = INTERACTIVE_DENY_RULES.filter(
    (rule) => !list.includes(rule) && !ledgerRows.has(rule),
  );
  const toAdd = ctx.ledger === null && !ctx.authorized ? [] : missing;
  if (ctx.ledger === null && !ctx.authorized) pending.denyRows.push(...missing);
  if (toAdd.length === 0) return false;
  additions.denyRowsWritten.push(...toAdd);
  permissions.deny = [...list, ...toAdd];
  root.permissions = permissions;
  return true;
}

function instructionsBlock(entry: ClaudeSessionStartHookEntry): string {
  return [
    `Could not parse the existing ${CLAUDE_SETTINGS_REL} as JSON, so Agent Kit did not touch it.`,
    "Add these hooks by hand (create the arrays if they do not exist).",
    "Under hooks.SessionStart:",
    "",
    JSON.stringify(entry, null, 2),
    "",
    'Under hooks.PreToolUse, in a group with "matcher": "Bash":',
    "",
    JSON.stringify(buildGuardShellHookEntry(), null, 2),
  ].join("\n");
}

export interface WriteSessionStartHookResult {
  relativePath: string;
  /** "skipped-symlink": settings.json, .claude/ or the ledger resolves outside the project; nothing written. */
  status: SessionStartHookStatus | "skipped-symlink";
  instructions?: string;
  /** Kit rows/entries not written because no ledger says whether the operator deleted them. */
  pending?: ClaudeSettingsPending;
  /** Ledger path, set when this call created or changed the ledger file. */
  ledgerPath?: string;
  /** allow/deny rows this call added to or removed from the file (empty when nothing changed). */
  permissionChanges?: PermissionRowChange[];
  /** Merge allow rows in the written file with no PreToolUse(Bash) guard hook beside them. */
  mergeAllowWithoutGuard?: string[];
  /** Set when `hookCliCheck` ran and no CLI resolves for the hooks: the guard checks nothing. */
  hookCliMissing?: boolean;
  /** Merge allow rows of the user in the file while no CLI resolves for the guard hook. */
  mergeAllowWithoutCli?: string[];
}

export interface PermissionRowChange {
  change: "added" | "removed";
  kind: "allow" | "deny";
  row: string;
}

function permissionRowsOf(root: unknown, kind: "allow" | "deny"): string[] {
  if (!isPlainObject(root) || !isPlainObject(root.permissions)) return [];
  const list = root.permissions[kind];
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
}

function parseSettingsObject(raw: string | null): Record<string, unknown> {
  if (raw === null || raw.trim() === "") return {};
  try {
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** allow/deny rows present after but not before (added) and before but not after (removed), allow first. */
export function diffPermissionRows(
  beforeRaw: string | null,
  afterRaw: string,
): PermissionRowChange[] {
  const before = parseSettingsObject(beforeRaw);
  const after = parseSettingsObject(afterRaw);
  const changes: PermissionRowChange[] = [];
  for (const kind of ["allow", "deny"] as const) {
    const had = permissionRowsOf(before, kind);
    const has = permissionRowsOf(after, kind);
    for (const row of has) if (!had.includes(row)) changes.push({ change: "added", kind, row });
    for (const row of had) if (!has.includes(row)) changes.push({ change: "removed", kind, row });
  }
  return changes;
}

/** True when a PreToolUse group whose matcher covers Bash carries the kit guard hook. */
export function settingsHaveGuardHook(root: unknown): boolean {
  if (!isPlainObject(root) || !isPlainObject(root.hooks)) return false;
  const groups = root.hooks.PreToolUse;
  if (!Array.isArray(groups)) return false;
  return groups.some((g) => {
    if (!isPlainObject(g)) return false;
    const matcher = g.matcher;
    const coversBash =
      matcher === undefined ||
      matcher === "" ||
      matcher === "*" ||
      (typeof matcher === "string" && /\bBash\b/.test(matcher));
    return coversBash && groupHasMarker(g, GUARD_SHELL_HOOK_MARKER);
  });
}

/**
 * Merge allow rows (`isMergeAllowRow`) in the parsed settings object(s) when none of
 * them wires the guard hook; empty when the guard is present or no merge row is
 * allowed. Several objects = settings files Claude Code merges (shared + local).
 */
export function mergeAllowRowsWithoutGuard(...roots: unknown[]): string[] {
  if (roots.some(settingsHaveGuardHook)) return [];
  return roots.flatMap((r) => permissionRowsOf(r, "allow")).filter(isMergeAllowRow);
}

/**
 * User-facing block for `update --claude`: each allow/deny row added or removed, with the
 * reason. Empty when no row changed. Also warns about merge allow rows of the user that
 * sit in the file without the guard hook.
 */
export function formatPermissionsChanged(
  changes: readonly PermissionRowChange[],
  opts: { mergeAllowWithoutGuard: readonly string[] },
): string[] {
  if (changes.length === 0) return [];
  const lines = [`Permissions changed in ${CLAUDE_SETTINGS_REL}:`];
  for (const c of changes) {
    lines.push(
      c.change === "added"
        ? `  + ${c.kind} ${c.row} -- narrows permissions (native deny backstop)`
        : `  - ${c.kind} ${c.row} -- written by an earlier kit version; the kit no longer allows merges`,
    );
  }
  if (changes.some((c) => c.change === "removed" && c.kind === "allow" && isMergeAllowRow(c.row))) {
    lines.push(...STAGING_MERGE_REMOVED_LINES);
  }
  if (opts.mergeAllowWithoutGuard.length > 0) {
    lines.push(
      `  WARNING: merge allow rows without the PreToolUse(Bash) \`agent-kit guard shell\` hook (guard rule \`pr-merge-protected-base\`): a merge into main/master/prod runs without a prompt. Add the guard hook back to ${CLAUDE_SETTINGS_REL} by hand or remove these rows.`,
    );
  }
  return lines;
}

export async function writeClaudeSessionStartHook(
  rootDir: string,
  opts: { authorized?: boolean; hookCliCheck?: () => Promise<boolean> } = {},
): Promise<WriteSessionStartHookResult> {
  const authorized = opts.authorized ?? true;
  const abs = resolveContained(rootDir, CLAUDE_SETTINGS_REL);
  // Lexical containment does not stop a symlinked settings.json or .claude/ dir.
  if (!(await isRealWriteTargetContained(rootDir, abs))) {
    return { relativePath: CLAUDE_SETTINGS_REL, status: "skipped-symlink" };
  }
  let ledger: ClaudeSettingsLedger | null;
  try {
    ledger = await loadClaudeSettingsLedger(rootDir);
  } catch (err) {
    if (err instanceof ClaudeSettingsLedgerSymlinkError) {
      return { relativePath: CLAUDE_SETTINGS_REL, status: "skipped-symlink" };
    }
    throw err;
  }
  let existing: string | null = null;
  try {
    existing = await readFile(abs, "utf8");
  } catch {
    existing = null;
  }

  const merged = mergeSessionStartHookIntoSettings(existing, { ledger, authorized });
  if (merged.status === "unavailable" || merged.content === null) {
    return {
      relativePath: CLAUDE_SETTINGS_REL,
      status: "unavailable",
      instructions: merged.instructions,
    };
  }

  if (merged.status !== "unchanged") {
    await ensureDir(path.dirname(abs));
    await replaceFile(abs, merged.content);
  }

  const written = parseSettingsObject(merged.content);
  const result: WriteSessionStartHookResult = {
    relativePath: CLAUDE_SETTINGS_REL,
    status: merged.status,
    permissionChanges: diffPermissionRows(existing, merged.content),
    mergeAllowWithoutGuard: mergeAllowRowsWithoutGuard(written),
  };
  if (opts.hookCliCheck && !(await opts.hookCliCheck())) {
    result.hookCliMissing = true;
    const live = permissionRowsOf(written, "allow").filter(isMergeAllowRow);
    if (live.length > 0) result.mergeAllowWithoutCli = live;
  }
  if (merged.pending && (merged.pending.denyRows.length || merged.pending.hookEntries.length)) {
    result.pending = merged.pending;
  }
  // Forget the retired rows once they are out of the file: a row the user adds later is theirs.
  const forgetAllowRows = retiredRowsInLedger(ledger);
  if (
    authorized &&
    merged.ledgerAdditions &&
    (forgetAllowRows.length > 0 || ledgerGrows(ledger, merged.ledgerAdditions))
  ) {
    // Authorized run: a malformed ledger is replaced (operator authority).
    await saveClaudeSettingsLedger(rootDir, merged.ledgerAdditions, {
      overwriteInvalid: true,
      forgetAllowRows,
    });
    result.ledgerPath = CLAUDE_SETTINGS_LEDGER_REL;
  }
  return result;
}

export function ledgerGrows(
  ledger: ClaudeSettingsLedger | null,
  add: ClaudeLedgerAdditions,
): boolean {
  if (ledger === null) return true;
  const rows = new Set(ledger.denyRowsWritten);
  const hooks = new Set(ledger.hookEntriesWritten.map((h) => `${h.event}\0${h.marker}`));
  return (
    add.denyRowsWritten.some((r) => !rows.has(r)) ||
    add.hookEntriesWritten.some((h) => !hooks.has(`${h.event}\0${h.marker}`))
  );
}

export interface ClaudeSettingsDriftReport {
  /** Kit deny rows the merge would add (ledger present, operator never had them). */
  denyRows: string[];
  /** Kit rows with no ledger to say whether the operator deleted them. */
  ambiguousDenyRows: string[];
  /** Merge allow rows an earlier kit version wrote (ledger-recorded) that are still in the file. */
  retiredAllowRows: string[];
  /** Kit hook entries absent from the file (missing or ambiguous). */
  hookEntries: ClaudeHookEntryRecord[];
}

/**
 * Read-only drift check for `update`: never writes the settings file or the
 * ledger. Returns null when there is nothing to report (no settings file, no
 * kit marker, unparseable file, unsafe symlink, or fully current).
 */
export async function planClaudeSettingsDrift(
  rootDir: string,
): Promise<ClaudeSettingsDriftReport | null> {
  const abs = resolveContained(rootDir, CLAUDE_SETTINGS_REL);
  if (!(await isRealWriteTargetContained(rootDir, abs))) return null;
  let raw: string;
  try {
    raw = await readFile(abs, "utf8");
  } catch {
    return null;
  }
  let existing: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) return null;
    existing = parsed;
  } catch {
    return null;
  }
  const hooks = isPlainObject(existing.hooks) ? existing.hooks : {};
  const groupsOf = (event: string): unknown[] =>
    Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
  const kitEntries: ClaudeHookEntryRecord[] = [
    { event: SESSION_START_EVENT, marker: SESSION_START_HOOK_MARKER },
    { event: PRE_TOOL_USE_EVENT, marker: GUARD_SHELL_HOOK_MARKER },
  ];
  const present = kitEntries.filter((e) =>
    groupsOf(e.event).some((g) => groupHasMarker(g, e.marker)),
  );
  if (present.length === 0) return null;

  let ledger: ClaudeSettingsLedger | null;
  try {
    ledger = await loadClaudeSettingsLedger(rootDir);
  } catch (err) {
    if (err instanceof ClaudeSettingsLedgerSymlinkError) return null;
    throw err;
  }
  const merged = mergeSessionStartHookIntoSettings(raw, { ledger, authorized: false });
  if (merged.content === null) return null;
  const next = JSON.parse(merged.content) as Record<string, unknown>;
  const hadDeny = new Set(permissionRowsOf(existing, "deny"));
  const denyRows = permissionRowsOf(next, "deny").filter((r) => !hadDeny.has(r));
  const hasAllow = new Set(permissionRowsOf(existing, "allow"));
  const retiredAllowRows = retiredRowsInLedger(ledger).filter((r) => hasAllow.has(r));
  const ambiguousDenyRows = merged.pending?.denyRows ?? [];
  const missingEntries = kitEntries.filter((e) => !present.includes(e));
  const ledgerHas = (e: ClaudeHookEntryRecord): boolean =>
    Boolean(ledger?.hookEntriesWritten.some((h) => h.event === e.event && h.marker === e.marker));
  // A ledger-recorded deletion is the operator's choice: not drift.
  const hookEntries = missingEntries.filter((e) => !ledgerHas(e));
  if (
    denyRows.length === 0 &&
    ambiguousDenyRows.length === 0 &&
    retiredAllowRows.length === 0 &&
    hookEntries.length === 0
  ) {
    return null;
  }
  return { denyRows, ambiguousDenyRows, retiredAllowRows, hookEntries };
}

export function formatClaudeSettingsDrift(
  report: ClaudeSettingsDriftReport,
  opts: { protectedPath: boolean; applyCommand?: string },
): string[] {
  const rows = [...report.denyRows, ...report.ambiguousDenyRows];
  const lines = [
    `Claude settings drift in ${CLAUDE_SETTINGS_REL}${opts.protectedPath ? " (protected (skipped))" : ""}: update did not write it.`,
  ];
  if (rows.length > 0) {
    lines.push("Add to permissions.deny:", JSON.stringify(rows, null, 2));
    if (report.ambiguousDenyRows.length > 0) {
      lines.push(
        `(${report.ambiguousDenyRows.length} row(s) ambiguous: no ${CLAUDE_SETTINGS_LEDGER_REL} ledger, so a deliberate deletion cannot be told apart.)`,
      );
    }
  }
  if (report.retiredAllowRows.length > 0) {
    lines.push(
      "Remove from permissions.allow (written by an earlier kit version):",
      JSON.stringify(report.retiredAllowRows, null, 2),
      ...STAGING_MERGE_REMOVED_LINES,
    );
  }
  if (report.hookEntries.length > 0) {
    lines.push("Missing hook entries (add by hand or use the command below):");
    for (const e of report.hookEntries) lines.push(`  ${e.event}: ${e.marker}`);
  }
  lines.push(`Apply with: agent-kit ${opts.applyCommand ?? "update --claude"}`);
  return lines;
}
