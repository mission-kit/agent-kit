/**
 * What shows that Qwen Code is in use, and whether the kit's files for it are here
 * (ADR 2026-08-13_claude-cli-kit-load-bootstrap.md, Amend 2026-12-23). Read-only.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { QWEN_ADAPTER_MARKER, QWEN_COMMANDS_DIR_REL } from "../generator/qwen-command-adapters.js";
import {
  QWEN_HOOK_MARKERS,
  QWEN_SETTINGS_LEDGER_REL,
  QWEN_SETTINGS_REL,
} from "../generator/qwen-settings.js";
import { isRealWriteTargetContained, resolveContained } from "../lifecycle/paths.js";
import { isProtectedPath } from "../lifecycle/protected.js";
import { MANIFEST_RELATIVE_PATH } from "../manifest/types.js";
import { resolveBinOnPath } from "../readiness/env-checks.js";
import { fileExists } from "../utils/fs.js";
import { stripKitSettings } from "./claude-remove.js";
import type { HarnessDetection, HarnessDetectOptions, HarnessRefusal } from "./types.js";

const QWEN_DIR = ".qwen";
/** Desktop metadata, never written by Qwen Code or its users on purpose. */
const IGNORED_ENTRIES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

async function entries(rootDir: string, rel: string): Promise<string[]> {
  const names = await readdir(path.join(rootDir, rel)).catch(() => []);
  return names.filter((name) => !IGNORED_ENTRIES.has(name)).sort();
}

const text = (rootDir: string, rel: string) =>
  readFile(path.join(rootDir, rel), "utf8").catch(() => "");

/** The settings file holds something besides the kit's hooks. */
function hasOwnSettings(raw: string): boolean {
  try {
    const settings: unknown = JSON.parse(raw);
    if (typeof settings !== "object" || settings === null) return true;
    const own = stripKitSettings(settings as Record<string, unknown>, null, QWEN_HOOK_MARKERS);
    // Qwen Code stamps `$version` into a file it migrates.
    return own === null || Object.keys(own).some((key) => key !== "$version");
  } catch {
    return true;
  }
}

/** First `.qwen/` entry that is not one of the kit's files. */
async function projectSignal(rootDir: string): Promise<string | null> {
  for (const name of await entries(rootDir, QWEN_DIR)) {
    const rel = `${QWEN_DIR}/${name}`;
    if (rel === QWEN_COMMANDS_DIR_REL) {
      for (const command of await entries(rootDir, rel)) {
        const commandRel = `${rel}/${command}`;
        if (!(await text(rootDir, commandRel)).includes(QWEN_ADAPTER_MARKER)) return commandRel;
      }
    } else if (rel !== QWEN_SETTINGS_REL || hasOwnSettings(await text(rootDir, rel))) {
      return rel;
    }
  }
  return null;
}

/** `qwen` on PATH, or null. */
export async function qwenOnPath(options: HarnessDetectOptions = {}): Promise<string | null> {
  return resolveBinOnPath(
    "qwen",
    options.env ?? process.env,
    options.platform ?? process.platform,
  ).catch(() => null);
}

/** Project evidence first (it travels with the repository), then `qwen` on PATH. */
export async function detectQwen(
  rootDir: string,
  options: HarnessDetectOptions,
): Promise<HarnessDetection | null> {
  const entry = await projectSignal(rootDir);
  if (entry) return { source: `found ${entry}` };
  return (await qwenOnPath(options)) ? { source: "`qwen` is on PATH" } : null;
}

/** The two refusals of a run without `--qwen`; the rules are those of `refuseClaude`. */
export async function refuseQwen(
  rootDir: string,
  { protectedGlobs = [] }: HarnessDetectOptions,
): Promise<HarnessRefusal | undefined> {
  const commands = await entries(rootDir, QWEN_COMMANDS_DIR_REL);
  const targets = [
    QWEN_SETTINGS_REL,
    QWEN_SETTINGS_LEDGER_REL,
    `${QWEN_COMMANDS_DIR_REL}/run-plan.md`,
    ...commands.map((name) => `${QWEN_COMMANDS_DIR_REL}/${name}`),
  ];
  for (const rel of targets) {
    if (await isRealWriteTargetContained(rootDir, resolveContained(rootDir, rel))) continue;
    return {
      warn: true,
      reason: `${rel} is a symlink or resolves outside the project: its commands and hooks were not written.`,
    };
  }
  if (
    isProtectedPath(QWEN_SETTINGS_REL, protectedGlobs) &&
    !(await fileExists(path.join(rootDir, QWEN_SETTINGS_LEDGER_REL)))
  ) {
    return {
      warn: false,
      reason: `${QWEN_SETTINGS_REL} is protected in ${MANIFEST_RELATIVE_PATH}: its commands and hooks were not written. Use --qwen to add them.`,
    };
  }
  return undefined;
}

/** A command pointer or a hook of the kit is here. */
export async function hasQwenKitFiles(rootDir: string): Promise<boolean> {
  const settings = await text(rootDir, QWEN_SETTINGS_REL);
  if (QWEN_HOOK_MARKERS.some((marker) => settings.includes(marker))) return true;
  for (const name of await entries(rootDir, QWEN_COMMANDS_DIR_REL)) {
    const rel = `${QWEN_COMMANDS_DIR_REL}/${name}`;
    if ((await text(rootDir, rel)).includes(QWEN_ADAPTER_MARKER)) return true;
  }
  return false;
}
