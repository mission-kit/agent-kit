/** What `doctor` says about the Claude Code files. Read-only. */
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  CLAUDE_COMMANDS_DIR_REL,
  discoverInstalledCommands,
} from "../generator/claude-command-adapters.js";
import {
  CLAUDE_SETTINGS_REL,
  GUARD_SHELL_HOOK_MARKER,
  mergeAllowRowsWithoutGuard,
  SESSION_START_HOOK_MARKER,
} from "../generator/claude-session-start-hook.js";
import {
  buildKitStatusLineEntry,
  CLAUDE_SETTINGS_LOCAL_REL,
  CLAUDE_STATUSLINE_FLAG,
  isKitStatusLine,
  KIT_STATUSLINE_COMMAND,
  userClaudeSettingsPath,
} from "../generator/claude-statusline-setting.js";
import { findKitCliOnPath } from "../lifecycle/kit-bin.js";
import { cliCommand, NPX_CLI_PREFIX, withoutNpxCachePath } from "../lifecycle/npx-run.js";
import { loadAgentKitManifest } from "../manifest/index.js";
import { findOnPath } from "../utils/find-on-path.js";
import { fileExists } from "../utils/fs.js";
import { probeGuardHook } from "./guard-probe.js";
import type { HarnessAdvisory } from "./types.js";
import { updateWithHarness } from "./update-flags.js";

/**
 * Soft advisory: `.claude/` exists (kit-load always emits `.claude/commands/agent-kit.md`)
 * but some installed `.cursor/commands/*.md` have no `.claude/commands/<name>.md`
 * pointer adapter, so `/run-plan`, `/handoff` etc. are not recognized in Claude Code.
 * Silent without `.claude/`, without installed kit commands to adapt, or when the manifest
 * has a list of coding agents without Claude Code in it (an empty list included). Read-only:
 * adoption is the operator's `agent-kit update --claude` (issue #92).
 */
export async function assessClaudeCommandAdapters(rootDir: string): Promise<string[]> {
  const root = path.resolve(rootDir);
  if (!(await fileExists(path.join(root, ".claude")))) return [];
  const sources = await discoverInstalledCommands(root);
  if (sources.length === 0) return [];
  const missing: string[] = [];
  for (const { name } of sources) {
    if (!(await fileExists(path.join(root, CLAUDE_COMMANDS_DIR_REL, `${name}.md`)))) {
      missing.push(name);
    }
  }
  if (missing.length === 0) return [];
  const manifest = await loadAgentKitManifest(root).catch(() => null);
  if (manifest?.harnesses && !manifest.harnesses.includes("claude")) return [];
  const shown = missing.slice(0, 3).map((n) => `/${n}`);
  const more = missing.length > shown.length ? `, +${missing.length - shown.length} more` : "";
  return [
    `Claude Code command adapters missing: ${missing.length} of ${sources.length} installed kit commands have no \`.claude/commands/<name>.md\` (${shown.join(", ")}${more}), so they are not recognized as slash commands. Run \`${cliCommand(await updateWithHarness(root, "claude"))}\` to generate them. ${UPDATE_CLAUDE_WRITES}`,
  ];
}

/**
 * Every file `update --claude` writes, said wherever the CLI recommends the command:
 * the adapters and the `.claude/settings.json` merge with its permission rows. A
 * shorter claim hid the permission change (public issue #172).
 */
export const UPDATE_CLAUDE_WRITES =
  "It writes `.claude/commands/*` and merges into `.claude/settings.json`: the SessionStart and PreToolUse(Bash) guard hooks, and deny rows for pushes to main/master and force pushes. It removes the merge allow rows an earlier version wrote. It prints every permission row it adds or removes.";

/**
 * Merge allow rows (`gh pr merge` / `glab mr merge`, hand-written or from an earlier kit version) rely on the
 * PreToolUse(Bash) `agent-kit guard shell` hook (rule `pr-merge-protected-base`) to deny
 * a merge into main. Flags them when neither `.claude/settings.json` nor
 * `.claude/settings.local.json` wires that hook. Silent when the files are absent or
 * unparseable (a file we cannot read is never guessed at).
 */
export async function assessClaudeMergeAllowGuard(rootDir: string): Promise<string[]> {
  const root = path.resolve(rootDir);
  const files = [CLAUDE_SETTINGS_REL, CLAUDE_SETTINGS_LOCAL_REL];
  const parsed: unknown[] = [];
  for (const rel of files) {
    try {
      parsed.push(JSON.parse(await readFile(path.join(root, rel), "utf8")));
    } catch {
      // absent or unparseable: contributes neither rows nor a hook
    }
  }
  const rows = mergeAllowRowsWithoutGuard(...parsed);
  if (rows.length === 0) return [];
  return [
    `Claude merge allow rows without the guard hook: ${rows.map((r) => `\`${r}\``).join(", ")} in ${files.map((f) => `\`${f}\``).join(" / ")} skip the merge prompt, but no PreToolUse(Bash) \`agent-kit guard shell\` hook is wired, so nothing denies a merge into main/master/prod (the rows rely on guard rule \`pr-merge-protected-base\`). Run \`${cliCommand("install --claude")}\` (or add the hook back by hand if you removed it) or remove the rows.`,
  ];
}

async function readSettingsObject(file: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export interface ClaudeStatusLineHealthDeps {
  /** User settings file (default `userClaudeSettingsPath()`). */
  userSettingsPath?: string;
  /** PATH lookup for `agent-kit` (default `findOnPath` without the npx cache). */
  findAgentKit?: () => Promise<string | null>;
  /** PATH lookup for the CLI under either name (default `findKitCliOnPath`). */
  findKitCli?: () => Promise<string | null>;
}

/**
 * Advisories for a kit `statusLine` in `.claude/settings.json` (written by
 * `--claude-statusline`): `.claude/settings.local.json` shadows it; it replaces
 * the user-level statusLine; the entry drifted; `agent-kit` is not on PATH, so
 * the bare command prints nothing. Silent without the kit entry. Read-only.
 */
export async function assessClaudeStatusLine(
  rootDir: string,
  deps: ClaudeStatusLineHealthDeps = {},
): Promise<string[]> {
  const root = path.resolve(rootDir);
  const project = await readSettingsObject(path.join(root, CLAUDE_SETTINGS_REL));
  if (!project || !isKitStatusLine(project.statusLine)) return [];
  const out: string[] = [];
  const local = await readSettingsObject(path.join(root, CLAUDE_SETTINGS_LOCAL_REL));
  if (local?.statusLine !== undefined) {
    out.push(
      `Claude kit statusLine in \`${CLAUDE_SETTINGS_REL}\` is shadowed by the statusLine in \`${CLAUDE_SETTINGS_LOCAL_REL}\` (the higher level wins), so it is not shown. Remove one of them, or chain \`${KIT_STATUSLINE_COMMAND}\` from the local command.`,
    );
  } else {
    const user = await readSettingsObject(deps.userSettingsPath ?? userClaudeSettingsPath());
    if (user?.statusLine !== undefined) {
      out.push(
        `Claude kit statusLine in \`${CLAUDE_SETTINGS_REL}\` replaces the statusLine in your user settings for this project (project wins over user). Remove the project entry, or chain \`${KIT_STATUSLINE_COMMAND}\` from your own command.`,
      );
    }
  }
  if (JSON.stringify(project.statusLine) !== JSON.stringify(buildKitStatusLineEntry())) {
    out.push(
      `Claude kit statusLine in \`${CLAUDE_SETTINGS_REL}\` differs from the current entry. Run \`${cliCommand(`update ${CLAUDE_STATUSLINE_FLAG}`)}\`.`,
    );
  }
  const find = deps.findAgentKit ?? (() => findOnPath("agent-kit", { env: withoutNpxCachePath() }));
  if (!(await find().catch(() => null))) {
    // The command in settings.json is the entry the kit recognises as its own, so it keeps
    // the `agent-kit` name in 6.x.
    const missionkit = await (deps.findKitCli ?? findKitCliOnPath)().catch(() => null);
    out.push(
      missionkit
        ? `Claude kit statusLine runs \`${KIT_STATUSLINE_COMMAND}\`, but only \`missionkit\` is on PATH, so the status line stays blank. Change its command to \`missionkit statusline\` in \`${CLAUDE_SETTINGS_REL}\` (the kit then leaves the entry to you).`
        : `Claude kit statusLine runs \`${KIT_STATUSLINE_COMMAND}\`, but no \`agent-kit\` is on PATH, so the status line stays blank. Install the CLI: \`${NPX_CLI_PREFIX} setup-global\`.`,
    );
  }
  return out;
}

/**
 * Capability probe for the Claude PreToolUse(Bash) guard. Silent when
 * `.claude/settings.json` is absent or unreadable. With the guard marker present, runs
 * the resolved CLI on a force-push to main and requires a `deny` decision; an older
 * or stale CLI would fail open at runtime, so this surfaces it. A CLI that is not
 * installed gets its own message, with the install command. SessionStart marker
 * without the guard marker means the settings predate the guard hook.
 */
export async function assessClaudeGuardProbe(rootDir: string): Promise<string[]> {
  const root = path.resolve(rootDir);
  let text: string;
  try {
    text = await readFile(path.join(root, CLAUDE_SETTINGS_REL), "utf8");
  } catch {
    return [];
  }
  if (!text.includes(GUARD_SHELL_HOOK_MARKER)) {
    return text.includes(SESSION_START_HOOK_MARKER)
      ? [
          `Claude SessionStart hook is installed but the PreToolUse guard hook is absent from \`.claude/settings.json\`. Run \`${cliCommand("install --claude")}\`.`,
        ]
      : [];
  }
  const stale =
    "Claude guard hook active but resolved CLI is too old or stale dist; update the CLI / rebuild.";
  const probe = await probeGuardHook(root, "claude");
  if (probe === "no-cli") {
    return [
      `Claude guard hook is installed but no \`missionkit\` or \`agent-kit\` CLI was found, so it does not check shell commands. Install the CLI: \`${NPX_CLI_PREFIX} setup-global\`.`,
    ];
  }
  return probe === "ok" ? [] : [stale];
}

/** `Harness.report` of Claude Code. */
export async function reportClaude(rootDir: string): Promise<HarnessAdvisory[]> {
  const lead = await assessClaudeMergeAllowGuard(rootDir);
  const rest = [
    ...(await assessClaudeGuardProbe(rootDir)),
    ...(await assessClaudeCommandAdapters(rootDir)),
    ...(await assessClaudeStatusLine(rootDir)),
  ];
  return [...lead.map((text) => ({ text, lead: true })), ...rest.map((text) => ({ text }))];
}
