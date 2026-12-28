/**
 * Codex: `.agents/skills/<name>/` pointers and two hooks in `.codex/hooks.json`
 * (ADR 2026-08-13_claude-cli-kit-load-bootstrap.md, Amend 2026-12-26; docs/codex-surface.md).
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  CODEX_GUARD_MARKER,
  CODEX_HOOK_MARKERS,
  CODEX_HOOKS_LEDGER_REL,
  CODEX_HOOKS_REL,
  codexHooksDrifted,
  codexManualSteps,
  writeCodexHooks,
} from "../generator/codex-hooks.js";
import {
  CODEX_ADAPTER_MARKER,
  CODEX_SKILLS_DIR_REL,
  codexSkillRel,
  generateCodexSkills,
  renderCodexSkill,
} from "../generator/codex-skill-adapters.js";
import { cliCommand } from "../lifecycle/npx-run.js";
import { removeHarnessFiles } from "./claude-remove.js";
import {
  codexOnPath,
  detectCodex,
  hasCodexKitFiles,
  readCodexHookApproval,
} from "./codex-detect.js";
import {
  type PointerHarnessSpec,
  refreshPointerHarness,
  refusePointerHarness,
  writePointerHarness,
} from "./pointer-harness.js";
import { assessGuardCli, assessPointers, missingHookMarkers } from "./pointer-report.js";
import type { Harness, HarnessAdvisory } from "./types.js";
import { updateWithHarness } from "./update-flags.js";

const CODEX: PointerHarnessSpec = {
  id: "codex",
  displayName: "Codex",
  pointerNoun: "skills",
  settingsNoun: "hooks",
  pointersDirRel: CODEX_SKILLS_DIR_REL,
  settingsRel: CODEX_HOOKS_REL,
  ledgerRel: CODEX_HOOKS_LEDGER_REL,
  approvalLine:
    "Codex asks you to trust the folder and to review its hooks the next time you start `codex` here; until then it loads the skills, without session context or shell guard. Run a kit command as `$handoff`, not `/handoff`.",
  generatePointers: generateCodexSkills,
  writeSettings: writeCodexHooks,
  settingsDrifted: codexHooksDrifted,
  manualSteps: codexManualSteps,
};

/** `Harness.report` of Codex: silent without the kit's files. */
async function reportCodex(rootDir: string): Promise<HarnessAdvisory[]> {
  const root = path.resolve(rootDir);
  if (!(await hasCodexKitFiles(root))) return [];
  const update = `Run \`${cliCommand(await updateWithHarness(root, "codex"))}\``;
  const hooks = await readFile(path.join(root, CODEX_HOOKS_REL), "utf8").catch(() => "");
  const present = CODEX_HOOK_MARKERS.some((marker) => hooks.includes(marker));
  const lines: string[] = [];
  // On a machine without Codex there is no approval to look for.
  if (
    present &&
    (await codexOnPath()) !== null &&
    (await readCodexHookApproval(root)) === "undecided"
  ) {
    lines.push(
      "Codex hooks wait for your approval, so there is no session context and no shell guard yet: start `codex` here, trust the folder and approve the project hooks when it asks.",
    );
  }
  const missing = await missingHookMarkers(root, hooks, {
    ledgerRel: CODEX_HOOKS_LEDGER_REL,
    markers: CODEX_HOOK_MARKERS,
  });
  if (missing.length > 0) {
    lines.push(
      `Codex hooks missing in \`${CODEX_HOOKS_REL}\` (${missing.map((m) => `\`${m}\``).join(", ")}): ${update} to add them, or to see the steps by hand when that file is not plain JSON.`,
    );
  }
  if (hooks.includes(CODEX_GUARD_MARKER)) {
    lines.push(...(await assessGuardCli(root, "Codex", "codex")));
  }
  lines.push(
    ...(await assessPointers(root, update, {
      ...CODEX,
      adapterMarker: CODEX_ADAPTER_MARKER,
      relPath: codexSkillRel,
      render: renderCodexSkill,
      typed: (name) => `$${name}`,
    })),
  );
  return lines.map((text) => ({ text }));
}

export const codexHarness: Harness = {
  id: "codex",
  displayName: "Codex",
  owns: [`${CODEX_SKILLS_DIR_REL}/`, CODEX_HOOKS_REL, CODEX_HOOKS_LEDGER_REL],
  sinceHarnessList: true,
  detect: detectCodex,
  refusal: (rootDir, options) =>
    refusePointerHarness(CODEX, codexSkillRel("run-plan"), rootDir, options),
  hasFiles: hasCodexKitFiles,
  plan: async () => ({
    where: ".agents/, .codex/",
    writes: [
      `${CODEX_SKILLS_DIR_REL}/<command>/ (one skill per kit command, run as $<command>)`,
      `${CODEX_HOOKS_REL} (session context and shell guard hooks)`,
    ],
  }),
  write: (context) => writePointerHarness(CODEX, context),
  refresh: (context) => refreshPointerHarness(CODEX, context),
  report: reportCodex,
  remove: (rootDir, keep) =>
    removeHarnessFiles(rootDir, keep, {
      commandsDirRel: CODEX_SKILLS_DIR_REL,
      adapterMarker: CODEX_ADAPTER_MARKER,
      settingsRel: CODEX_HOOKS_REL,
      ledgerRel: CODEX_HOOKS_LEDGER_REL,
      hookMarkers: CODEX_HOOK_MARKERS,
    }),
};
