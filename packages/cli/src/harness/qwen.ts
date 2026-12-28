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
import { removeHarnessFiles } from "./claude-remove.js";
import {
  type PointerHarnessSpec,
  refreshPointerHarness,
  writePointerHarness,
} from "./pointer-harness.js";
import { detectQwen, hasQwenKitFiles, refuseQwen } from "./qwen-detect.js";
import { reportQwen } from "./qwen-report.js";
import type { Harness } from "./types.js";

const QWEN: PointerHarnessSpec = {
  id: "qwen",
  displayName: "Qwen Code",
  pointerNoun: "commands",
  settingsNoun: "settings",
  pointersDirRel: QWEN_COMMANDS_DIR_REL,
  settingsRel: QWEN_SETTINGS_REL,
  ledgerRel: QWEN_SETTINGS_LEDGER_REL,
  approvalLine:
    "Qwen Code asks you to approve the project hooks the first time you start `qwen` here; until then it loads the commands, without session context or shell guard.",
  generatePointers: generateQwenCommandAdapters,
  writeSettings: writeQwenSettings,
  settingsDrifted: qwenSettingsDrifted,
  manualSteps: qwenManualSteps,
};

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
  write: (context) => writePointerHarness(QWEN, context),
  refresh: (context) => refreshPointerHarness(QWEN, context),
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
