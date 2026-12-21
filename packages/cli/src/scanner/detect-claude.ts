/**
 * Claude Code detection for `install` and `update` (ADR
 * 2026-08-13_claude-cli-kit-load-bootstrap.md, Amend 2026-12-19): the command
 * adapters and the `.claude/settings.json` hooks are written by default when
 * Claude Code is in use. `--claude` forces them, `--no-claude` turns detection
 * off. This module only reads.
 */
import { readdir } from "node:fs/promises";
import path from "node:path";
import { CLAUDE_COMMANDS_DIR_REL } from "../generator/claude-command-adapters.js";
import { AGENT_KIT_COMMAND_REL } from "../generator/claude-kit-load.js";
import { CLAUDE_SETTINGS_REL } from "../generator/claude-session-start-hook.js";
import { CLAUDE_SETTINGS_LEDGER_REL } from "../generator/claude-settings-ledger.js";
import { isRealWriteTargetContained, resolveContained } from "../lifecycle/paths.js";
import { isProtectedPath } from "../lifecycle/protected.js";
import { resolveBinOnPath } from "../readiness/env-checks.js";
import { fileExists } from "../utils/fs.js";

/** What showed that Claude Code is in use: the CLI on PATH, or an entry under `.claude/`. */
export type ClaudeSignal = { kind: "path" } | { kind: "project"; entry: string };

export interface DetectClaudeOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

/** Desktop metadata, never written by Claude Code or its users on purpose. */
const IGNORED_ENTRIES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

async function entries(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((name) => !IGNORED_ENTRIES.has(name)).sort();
  } catch {
    return [];
  }
}

/**
 * First `.claude/` entry the kit does not write on every install. Kit-load
 * always creates `.claude/commands/agent-kit.md`, so that file alone (or an
 * empty `.claude/commands/`) says nothing about Claude Code being used.
 */
async function projectSignal(rootDir: string): Promise<string | null> {
  const own = (await entries(path.join(rootDir, ".claude"))).find((name) => name !== "commands");
  if (own) return `.claude/${own}`;
  const command = (await entries(path.join(rootDir, CLAUDE_COMMANDS_DIR_REL))).find(
    (name) => `${CLAUDE_COMMANDS_DIR_REL}/${name}` !== AGENT_KIT_COMMAND_REL,
  );
  return command ? `${CLAUDE_COMMANDS_DIR_REL}/${command}` : null;
}

/** Project evidence first (it travels with the repository), then `claude` on PATH. */
export async function detectClaudeCode(
  rootDir: string,
  options: DetectClaudeOptions = {},
): Promise<ClaudeSignal | null> {
  const entry = await projectSignal(rootDir);
  if (entry) return { kind: "project", entry };
  const bin = await resolveBinOnPath(
    "claude",
    options.env ?? process.env,
    options.platform ?? process.platform,
  ).catch(() => null);
  return bin ? { kind: "path" } : null;
}

/** First Claude write target that a symlink takes outside the project, or null. */
async function escapingTarget(rootDir: string): Promise<string | null> {
  const commands = await entries(path.join(rootDir, CLAUDE_COMMANDS_DIR_REL));
  const targets = [
    CLAUDE_SETTINGS_REL,
    CLAUDE_SETTINGS_LEDGER_REL,
    AGENT_KIT_COMMAND_REL,
    ...commands.map((name) => `${CLAUDE_COMMANDS_DIR_REL}/${name}`),
  ];
  for (const rel of targets) {
    if (!(await isRealWriteTargetContained(rootDir, resolveContained(rootDir, rel)))) return rel;
  }
  return null;
}

export interface ClaudeSurfaceOptions extends DetectClaudeOptions {
  /** Protected globs of the installed manifest (`resolveProtectedGlobs`). */
  protectedGlobs?: readonly string[];
}

export interface ClaudeSurfaceDecision {
  /** Write the Claude Code set (command adapters, settings hooks, ledger, permission rows). */
  enabled: boolean;
  /** One line for the log; absent when there is nothing to say (no signal, or an explicit flag). */
  notice?: string;
  /** A symlink kept the detected set from being written (the notice is a warning). */
  blocked?: boolean;
}

/**
 * `--claude` / `--no-claude` (true / false) decide without looking; with no
 * flag, detection decides. A detected run never turns a symlinked `.claude/`
 * into a failure: it says so and writes nothing there, while `--claude` keeps
 * refusing with an error. It also leaves a `.claude/settings.json` the operator
 * protected alone: the kit protects that file itself when it writes it, and
 * then its settings ledger exists.
 */
export async function resolveClaudeSurface(
  rootDir: string,
  flag: boolean | undefined,
  options: ClaudeSurfaceOptions = {},
): Promise<ClaudeSurfaceDecision> {
  if (flag !== undefined) return { enabled: flag };
  const signal = await detectClaudeCode(rootDir, options);
  if (!signal) return { enabled: false };
  const source = signal.kind === "path" ? "`claude` is on PATH" : `found ${signal.entry}`;
  const escaping = await escapingTarget(rootDir);
  if (escaping) {
    return {
      enabled: false,
      blocked: true,
      notice: `Claude Code detected (${source}), but ${escaping} is a symlink or resolves outside the project: its commands and hooks were not written.`,
    };
  }
  if (
    isProtectedPath(CLAUDE_SETTINGS_REL, options.protectedGlobs ?? []) &&
    !(await fileExists(path.join(rootDir, CLAUDE_SETTINGS_LEDGER_REL)))
  ) {
    return {
      enabled: false,
      notice: `Claude Code detected (${source}), but ${CLAUDE_SETTINGS_REL} is protected in .cursor/agent-kit.json: its commands and hooks were not written. Use --claude to add them.`,
    };
  }
  return {
    enabled: true,
    notice: `Claude Code detected (${source}): including its slash commands and hooks. Use --no-claude to leave them out.`,
  };
}
