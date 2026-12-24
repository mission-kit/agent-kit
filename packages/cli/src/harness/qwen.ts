/**
 * Qwen Code: `.qwen/commands/<name>.md` pointers and two hooks in `.qwen/settings.json`
 * (ADR 2026-08-13_claude-cli-kit-load-bootstrap.md, Amend 2026-12-23; docs/qwen-code-surface.md).
 */
import {
  generateQwenCommandAdapters,
  QWEN_ADAPTER_MARKER,
  QWEN_COMMANDS_DIR_REL,
} from "../generator/qwen-command-adapters.js";
import {
  QWEN_HOOK_MARKERS,
  QWEN_SETTINGS_LEDGER_REL,
  QWEN_SETTINGS_REL,
  qwenManualSteps,
  qwenSettingsDrifted,
  writeQwenSettings,
} from "../generator/qwen-settings.js";
import { cliCommand } from "../lifecycle/npx-run.js";
import { pinnedCliSpec } from "../lifecycle/version.js";
import { logger } from "../utils/logger.js";
import { removeHarnessFiles } from "./claude-remove.js";
import { detectQwen, hasQwenKitFiles, refuseQwen } from "./qwen-detect.js";
import { reportQwen } from "./qwen-report.js";
import type { Harness, HarnessContext, HarnessRefreshResult, HarnessWriteResult } from "./types.js";
import { updateWithHarness } from "./update-flags.js";

const APPROVAL_LINE =
  "Qwen Code asks you to approve the project hooks the first time you start `qwen` here; until then it loads the commands, without session context or shell guard.";

async function write({ rootDir }: HarnessContext): Promise<HarnessWriteResult> {
  const files: HarnessWriteResult["files"] = [];
  const skippedSymlink: string[] = [];
  for (const { relativePath, status } of await generateQwenCommandAdapters(rootDir)) {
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
  const settings = await writeQwenSettings(rootDir);
  if (settings.status === "skipped-symlink") {
    skippedSymlink.push(QWEN_SETTINGS_REL);
    files.push({ path: QWEN_SETTINGS_REL, status: "unavailable" });
  } else if (settings.status === "unavailable") {
    // Not listed as a kit file: the caller would mark the user's file as protected by the kit.
    logger.warn(qwenManualSteps());
  } else {
    for (const path of [QWEN_SETTINGS_REL, QWEN_SETTINGS_LEDGER_REL]) {
      files.push({ path, status: "applied" });
    }
    if (settings.written.includes(QWEN_SETTINGS_REL)) logger.info(APPROVAL_LINE);
  }
  return { files, skippedSymlink };
}

async function refresh({
  rootDir,
  mergeAllowGate,
  selected,
}: HarnessContext & { selected: boolean }): Promise<HarnessRefreshResult> {
  if (!selected) {
    if (await qwenSettingsDrifted(rootDir)) {
      console.log(
        `Qwen Code hooks in ${QWEN_SETTINGS_REL} are out of date: update did not write them. Apply with: ${cliCommand(await updateWithHarness(rootDir, "qwen"))}`,
      );
    }
    return { written: [] };
  }
  const settings = await writeQwenSettings(rootDir);
  const written = [...settings.written];
  if (settings.status === "skipped-symlink") {
    return {
      written,
      failure: `Qwen Code settings not written: ${QWEN_SETTINGS_REL}, .qwen/ or the ledger resolves outside the project (symlink). Nothing was changed there.`,
    };
  }
  if (settings.status === "unavailable") {
    logger.warn(qwenManualSteps());
  } else {
    console.log(`Qwen Code settings ${settings.status}: ${QWEN_SETTINGS_REL}`);
    if (settings.written.includes(QWEN_SETTINGS_REL)) logger.info(APPROVAL_LINE);
  }

  const pointers = await generateQwenCommandAdapters(rootDir);
  const skipped = pointers.filter((p) => p.status === "skipped-symlink");
  if (skipped.length > 0) {
    return {
      written,
      failure: `Qwen Code commands not written for: ${skipped.map((p) => p.relativePath).join(", ")} (symlink outside the project). Nothing was changed there.`,
    };
  }
  const changed = pointers.filter((p) => p.status === "applied" || p.status === "refreshed");
  const customized = pointers.filter((p) => p.status === "preserved-customized").length;
  written.push(...changed.map((p) => p.relativePath));
  if (pointers.length > 0) {
    console.log(
      `Qwen Code commands: ${changed.length} written, ${pointers.length - changed.length - customized} unchanged${customized > 0 ? `, ${customized} preserved (customized)` : ""} (${QWEN_COMMANDS_DIR_REL}/)`,
    );
  }
  const cliMissing = mergeAllowGate ? !(await mergeAllowGate.cliResolvable()) : false;
  const closing = cliMissing
    ? [
        `Qwen Code hooks are off: no \`missionkit\` or \`agent-kit\` CLI for them to run, so there is no session context and no shell guard. Install one: npm i -g ${pinnedCliSpec()}`,
      ]
    : undefined;
  return { written, closing };
}

export const qwenHarness: Harness = {
  id: "qwen",
  displayName: "Qwen Code",
  owns: [`${QWEN_COMMANDS_DIR_REL}/`, QWEN_SETTINGS_REL, QWEN_SETTINGS_LEDGER_REL],
  sinceHarnessList: true,
  detect: detectQwen,
  refusal: refuseQwen,
  hasFiles: hasQwenKitFiles,
  plan: async () => ({
    where: ".qwen/",
    writes: [
      `${QWEN_COMMANDS_DIR_REL}/<command>.md (one pointer per kit command)`,
      `${QWEN_SETTINGS_REL} (session context and shell guard hooks)`,
    ],
  }),
  write,
  refresh,
  report: reportQwen,
  remove: (rootDir, keep) =>
    removeHarnessFiles(rootDir, keep, {
      commandsDirRel: QWEN_COMMANDS_DIR_REL,
      adapterMarker: QWEN_ADAPTER_MARKER,
      settingsRel: QWEN_SETTINGS_REL,
      ledgerRel: QWEN_SETTINGS_LEDGER_REL,
      hookMarkers: QWEN_HOOK_MARKERS,
    }),
};
