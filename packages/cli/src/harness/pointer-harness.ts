/**
 * `write`, `refresh` and `refusal` of a harness made of one pointer file per kit command and a
 * JSON file with the kit's two hooks (`generator/hook-settings.ts`): Qwen Code and Codex.
 */
import { readdir } from "node:fs/promises";
import path from "node:path";
import type { ClaudeCommandAdapterResult } from "../generator/claude-command-adapters.js";
import type { WriteHookSettingsResult } from "../generator/hook-settings.js";
import { installCliCommand } from "../lifecycle/hook-cli.js";
import { cliCommand } from "../lifecycle/npx-run.js";
import { isRealWriteTargetContained, resolveContained } from "../lifecycle/paths.js";
import { isProtectedPath } from "../lifecycle/protected.js";
import { MANIFEST_RELATIVE_PATH } from "../manifest/types.js";
import { fileExists } from "../utils/fs.js";
import { logger } from "../utils/logger.js";
import type {
  HarnessContext,
  HarnessDetectOptions,
  HarnessId,
  HarnessRefreshResult,
  HarnessRefusal,
  HarnessWriteResult,
} from "./types.js";
import { updateWithHarness } from "./update-flags.js";

export interface PointerHarnessSpec {
  id: HarnessId;
  displayName: string;
  /** What the pointers are in this agent: "commands", "skills". */
  pointerNoun: string;
  /** What the hooks file is called in messages: "settings", "hooks". */
  settingsNoun: string;
  pointersDirRel: string;
  settingsRel: string;
  ledgerRel: string;
  /** Printed when this run changed the hooks, which each person then has to approve. */
  approvalLine: string;
  generatePointers(rootDir: string): Promise<ClaudeCommandAdapterResult[]>;
  writeSettings(rootDir: string): Promise<WriteHookSettingsResult>;
  settingsDrifted(rootDir: string): Promise<boolean>;
  manualSteps(): string;
}

/** Desktop metadata, never written by a coding agent or its users on purpose. */
const IGNORED_ENTRIES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

export async function folderEntries(rootDir: string, rel: string): Promise<string[]> {
  const names = await readdir(path.join(rootDir, rel)).catch(() => []);
  return names.filter((name) => !IGNORED_ENTRIES.has(name)).sort();
}

export async function writePointerHarness(
  spec: PointerHarnessSpec,
  { rootDir }: HarnessContext,
): Promise<HarnessWriteResult> {
  const { settingsRel, ledgerRel } = spec;
  const files: HarnessWriteResult["files"] = [];
  const skippedSymlink: string[] = [];
  for (const { relativePath, status } of await spec.generatePointers(rootDir)) {
    if (status === "skipped-symlink") {
      skippedSymlink.push(relativePath);
      files.push({ path: relativePath, status: "unavailable" });
    } else {
      files.push({
        path: relativePath,
        status: status === "preserved-customized" ? "skipped-customized" : "applied",
      });
    }
  }
  const settings = await spec.writeSettings(rootDir);
  if (settings.status === "skipped-symlink") {
    skippedSymlink.push(settingsRel);
    files.push({ path: settingsRel, status: "unavailable" });
  } else if (settings.status === "unavailable") {
    // Not listed as a kit file: the caller would mark the user's file as protected by the kit.
    logger.warn(spec.manualSteps());
  } else {
    for (const rel of [settingsRel, ledgerRel]) files.push({ path: rel, status: "applied" });
    if (settings.written.includes(settingsRel)) logger.info(spec.approvalLine);
  }
  return { files, skippedSymlink };
}

export async function refreshPointerHarness(
  spec: PointerHarnessSpec,
  { rootDir, hookCliCheck, selected }: HarnessContext & { selected: boolean },
): Promise<HarnessRefreshResult> {
  const { displayName, settingsRel, pointerNoun, settingsNoun } = spec;
  if (!selected) {
    if (await spec.settingsDrifted(rootDir)) {
      console.log(
        `${displayName} hooks in ${settingsRel} are out of date: update did not write them. Apply with: ${cliCommand(await updateWithHarness(rootDir, spec.id))}`,
      );
    }
    return { written: [] };
  }
  const settings = await spec.writeSettings(rootDir);
  const written = [...settings.written];
  if (settings.status === "skipped-symlink") {
    return {
      written,
      failure: `${displayName} ${settingsNoun} not written: ${settingsRel}, ${path.posix.dirname(settingsRel)}/ or the ledger resolves outside the project (symlink). Nothing was changed there.`,
    };
  }
  if (settings.status === "unavailable") {
    logger.warn(spec.manualSteps());
  } else {
    console.log(`${displayName} ${settingsNoun} ${settings.status}: ${settingsRel}`);
    if (settings.written.includes(settingsRel)) logger.info(spec.approvalLine);
  }

  const pointers = await spec.generatePointers(rootDir);
  const skipped = pointers.filter((p) => p.status === "skipped-symlink");
  if (skipped.length > 0) {
    return {
      written,
      failure: `${displayName} ${pointerNoun} not written for: ${skipped.map((p) => p.relativePath).join(", ")} (symlink outside the project). Nothing was changed there.`,
    };
  }
  const changed = pointers.filter((p) => p.status === "applied" || p.status === "refreshed");
  const customized = pointers.filter((p) => p.status === "preserved-customized").length;
  written.push(...changed.map((p) => p.relativePath));
  if (pointers.length > 0) {
    console.log(
      `${displayName} ${pointerNoun}: ${changed.length} written, ${pointers.length - changed.length - customized} unchanged${customized > 0 ? `, ${customized} preserved (customized)` : ""} (${spec.pointersDirRel}/)`,
    );
  }
  const cliMissing = hookCliCheck ? !(await hookCliCheck()) : false;
  const closing = cliMissing
    ? [
        `${displayName} hooks are off: no \`missionkit\` or \`agent-kit\` CLI for them to run, so there is no session context and no shell guard. Install one: ${installCliCommand()}`,
      ]
    : undefined;
  return { written, closing };
}

/** The two refusals of a run without the flag; the rules are those of `refuseClaude`. */
export async function refusePointerHarness(
  {
    id,
    pointerNoun,
    pointersDirRel,
    settingsRel,
    ledgerRel,
  }: Pick<
    PointerHarnessSpec,
    "id" | "pointerNoun" | "pointersDirRel" | "settingsRel" | "ledgerRel"
  >,
  /** A pointer of a command every install has, present or not. */
  samplePointerRel: string,
  rootDir: string,
  { protectedGlobs = [] }: HarnessDetectOptions,
): Promise<HarnessRefusal | undefined> {
  const targets = [
    settingsRel,
    ledgerRel,
    samplePointerRel,
    ...(await folderEntries(rootDir, pointersDirRel)).map((name) => `${pointersDirRel}/${name}`),
  ];
  for (const rel of targets) {
    if (await isRealWriteTargetContained(rootDir, resolveContained(rootDir, rel))) continue;
    return {
      warn: true,
      reason: `${rel} is a symlink or resolves outside the project: its ${pointerNoun} and hooks were not written.`,
    };
  }
  if (
    isProtectedPath(settingsRel, protectedGlobs) &&
    !(await fileExists(path.join(rootDir, ledgerRel)))
  ) {
    return {
      warn: false,
      reason: `${settingsRel} is protected in ${MANIFEST_RELATIVE_PATH}: its ${pointerNoun} and hooks were not written. Use --${id} to add them.`,
    };
  }
  return undefined;
}
