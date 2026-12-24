/**
 * What shows that Claude Code, or a tool that reads its files, is in use, and whether the
 * kit's files for it are here (ADR 2026-08-13_claude-cli-kit-load-bootstrap.md, Amends
 * 2026-12-19 and 2026-12-23). `selection.ts` decides what follows. This module only reads.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  CLAUDE_ADAPTER_MARKER,
  CLAUDE_COMMANDS_DIR_REL,
} from "../generator/claude-command-adapters.js";
import { AGENT_KIT_COMMAND_REL } from "../generator/claude-kit-load.js";
import {
  CLAUDE_SETTINGS_REL,
  GUARD_SHELL_HOOK_MARKER,
  SESSION_START_HOOK_MARKER,
} from "../generator/claude-session-start-hook.js";
import { CLAUDE_SETTINGS_LEDGER_REL } from "../generator/claude-settings-ledger.js";
import { isRealWriteTargetContained, resolveContained } from "../lifecycle/paths.js";
import { isProtectedPath } from "../lifecycle/protected.js";
import { MANIFEST_RELATIVE_PATH } from "../manifest/types.js";
import { resolveBinOnPath } from "../readiness/env-checks.js";
import { fileExists } from "../utils/fs.js";
import type {
  HarnessDetection,
  HarnessDetectOptions,
  HarnessReader,
  HarnessRefusal,
} from "./types.js";

/** What showed that Claude Code is in use: the CLI on PATH, or an entry under `.claude/`. */
export type ClaudeSignal = { kind: "path" } | { kind: "project"; entry: string };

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
  options: HarnessDetectOptions = {},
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

/**
 * `Harness.refusal` of Claude Code. A run without `--claude` never turns a symlinked
 * `.claude/` into a failure: it says so and writes nothing there, while `--claude` keeps
 * refusing with an error. It also leaves a `.claude/settings.json` the operator protected
 * alone: the kit protects that file itself when it writes it, and then its settings
 * ledger exists.
 */
export async function refuseClaude(
  rootDir: string,
  { protectedGlobs = [] }: HarnessDetectOptions,
): Promise<HarnessRefusal | undefined> {
  const escaping = await escapingTarget(rootDir);
  if (escaping) {
    return {
      warn: true,
      reason: `${escaping} is a symlink or resolves outside the project: its commands and hooks were not written.`,
    };
  }
  if (
    isProtectedPath(CLAUDE_SETTINGS_REL, protectedGlobs) &&
    !(await fileExists(path.join(rootDir, CLAUDE_SETTINGS_LEDGER_REL)))
  ) {
    return {
      warn: false,
      reason: `${CLAUDE_SETTINGS_REL} is protected in ${MANIFEST_RELATIVE_PATH}: its commands and hooks were not written. Use --claude to add them.`,
    };
  }
  return undefined;
}

/** `Harness.detect` of Claude Code. */
export async function detectClaudeHarness(
  rootDir: string,
  options: HarnessDetectOptions,
): Promise<HarnessDetection | null> {
  const signal = await detectClaudeCode(rootDir, options);
  if (!signal) return null;
  return { source: signal.kind === "path" ? "`claude` is on PATH" : `found ${signal.entry}` };
}

/**
 * `Harness.hasFiles` of Claude Code: a command adapter or a hook of the kit. The settings
 * ledger does not count, since `--claude-statusline` creates it too.
 */
export async function hasClaudeKitFiles(rootDir: string): Promise<boolean> {
  const has = async (rel: string, markers: readonly string[]): Promise<boolean> => {
    const text = await readFile(path.join(rootDir, rel), "utf8").catch(() => "");
    return markers.some((marker) => text.includes(marker));
  };
  if (await has(CLAUDE_SETTINGS_REL, [SESSION_START_HOOK_MARKER, GUARD_SHELL_HOOK_MARKER])) {
    return true;
  }
  for (const name of await entries(path.join(rootDir, CLAUDE_COMMANDS_DIR_REL))) {
    const rel = `${CLAUDE_COMMANDS_DIR_REL}/${name}`;
    if (rel !== AGENT_KIT_COMMAND_REL && (await has(rel, [CLAUDE_ADAPTER_MARKER]))) return true;
  }
  return false;
}

/**
 * Grok Build has no files of its own: it reads the Claude Code ones (ADR
 * 2026-12-05_grok-build-target-via-claude-adapter.md, point 1). The signal is the `grok`
 * binary, the name `run-plan --backend grok` and `launch --harness grok` resolve.
 */
export const grokBuildReader: HarnessReader = {
  displayName: "Grok Build",
  detect: async (options) => {
    const bin = await resolveBinOnPath(
      "grok",
      options.env ?? process.env,
      options.platform ?? process.platform,
    ).catch(() => null);
    return bin ? "`grok` is on PATH" : null;
  },
  note: "in a folder it trusts (`grok --trust`)",
};
