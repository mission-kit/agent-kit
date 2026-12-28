/**
 * Every path of the kit, named once. This file is the only place that spells the kit folder.
 *
 * Two roots, equal today (ADR 2026-12-22_neutral-layout-missionkit-folder, 4g):
 *   - KIT_SOURCE_DIR: where the kit's own files are read from in the registry checkout.
 *   - KIT_DIR: the kit folder in the repository the kit is installed in.
 *
 * Three groups of paths, all POSIX and relative to the registry or repository root:
 *   - kit: files the kit ships. The only group that also exists under the source root
 *     (KIT_SOURCE_PATHS), so a copy names its source and its target separately.
 *   - contract: files of the repository that agents and the CLI read.
 *   - local: state of one machine or one session.
 * To move or rename a path, edit its value here. Keys are the stable names.
 *
 * How each consumer gets the paths:
 *   - The CLI imports `packages/cli/src/utils/kit-paths.ts`, which re-exports this file; the
 *     build bundles it into `dist/`.
 *   - `dashboard/` imports this file. It is plain `.mjs` because the published package runs
 *     the dashboard without a build and carries `dashboard/` as files.
 *   - `scripts/` and `packages/game` import this file by relative path (repository only).
 *   - Shell files, and `mcp/` (deployed on its own, without `dashboard/`), hold the folder in
 *     one root variable each. `scripts/check-kit-paths.mjs` lists and counts those lines.
 *   - `dashboard.html` gets paths from the snapshot, not from an import.
 */

/** The folder of the 6.x layout. Exported, like NEXT_ROOT, for the migration between the two. */
export const OLD_ROOT = ".cursor";

const SOURCE_ROOT = OLD_ROOT;
const TARGET_ROOT = OLD_ROOT;

/** The folder of the Mission Kit 7 layout, which also gives some files another name. */
export const NEXT_ROOT = ".missionkit";

/** Manifest of the Mission Kit 7 layout. The 6.x CLI only looks for it, to leave that repository alone. */
export const NEXT_LAYOUT_MANIFEST_REL = `${NEXT_ROOT}/manifest.json`;

/** Files the kit ships, under either root. */
function shippedPaths(root) {
  return {
    commands: `${root}/commands`,
    rules: `${root}/rules`,
    agents: `${root}/agents`,
    skills: `${root}/skills`,
    skillsCore: `${root}/skills/core`,
    skillsDomain: `${root}/skills/domain`,
    skillsCommunity: `${root}/skills/community`,
    scripts: `${root}/scripts`,
    hooks: `${root}/hooks`,
    hooksAgent: `${root}/hooks/agent`,
    hooksPreCommit: `${root}/hooks/pre-commit`,
    hooksConfig: `${root}/hooks.json`,
    templates: root === NEXT_ROOT ? `${root}/templates` : `${root}/context/templates`,
    configExample:
      root === NEXT_ROOT ? `${root}/config.example.json` : `${root}/context/config.example.json`,
  };
}

/** Files of the repository: installed state, preferences, session contract, documents. */
function contractPaths(root) {
  return {
    manifest: `${root}/agent-kit.json`,
    managedHashes: `${root}/agent-kit.managed-hashes.json`,
    claudeSettingsLedger: `${root}/agent-kit.claude-settings.json`,
    qwenSettingsLedger: `${root}/agent-kit.qwen-settings.json`,
    codexHooksLedger: `${root}/agent-kit.codex-hooks.json`,
    profile: `${root}/agent-kit.config.json`,
    config: `${root}/context/config.json`,
    personalization: `${root}/context/personalization.json`,
    projectContext: `${root}/project-context.md`,
    handoff: `${root}/HANDOFF.md`,
    plans: `${root}/plans`,
    plansArchive: `${root}/plans/archive`,
    plansAssets: `${root}/plans/assets`,
    memory: `${root}/memory`,
    memoryIndex: `${root}/memory/_index.md`,
    memoryDecisions: `${root}/memory/decisions`,
    memoryErrors: `${root}/memory/errors`,
    gateExitTickets: `${root}/gate-exit`,
    context: `${root}/context`,
  };
}

/** The same files in the 7 layout, for the ones with another name (ADR 2026-12-22, point 1). */
function nextContractPaths(root) {
  return {
    ...contractPaths(root),
    manifest: `${root}/manifest.json`,
    managedHashes: `${root}/managed-hashes.json`,
    claudeSettingsLedger: `${root}/claude-settings.json`,
    qwenSettingsLedger: `${root}/qwen-settings.json`,
    codexHooksLedger: `${root}/codex-hooks.json`,
    profile: `${root}/profile.json`,
    config: `${root}/config.json`,
    personalization: `${root}/personalization.json`,
  };
}

/** State of one machine or one session; nothing here is a contract. */
function localPaths(root) {
  return {
    loopLogs: `${root}/loop-logs`,
    loopStop: `${root}/loop.stop`,
    dogfood: `${root}/dogfood`,
    commsDrafts: `${root}/comms-drafts`,
    claims: `${root}/context/claims`,
    chat: `${root}/context/chat`,
    worktrees: `${root}/context/worktrees`,
    auditWait: `${root}/context/audit-wait`,
    current: `${root}/context/current`,
    backups: `${root}/context/backups`,
    archive: `${root}/context/archive`,
    queueLock: `${root}/context/run-plan-all.lock`,
    planIndex: `${root}/context/plan-index.json`,
    gateExit: `${root}/context/gate-exit.json`,
    readiness: `${root}/context/readiness.json`,
    installHealth: `${root}/context/install-health.json`,
    missionTiming: `${root}/context/mission-timing.json`,
    flightLog: `${root}/context/flight-log.json`,
    outcomeLedger: `${root}/context/outcome-ledger.json`,
    testResults: `${root}/context/test-results.json`,
    reviewLedger: `${root}/context/review-ledger.json`,
    costLedger: `${root}/context/cost-ledger.ndjson`,
    workerTodos: `${root}/context/worker-todos.ndjson`,
    sessionHours: `${root}/context/session-hours.json`,
    fieldReportCadence: `${root}/context/field-report-cadence.json`,
    fieldReportDismissals: `${root}/context/field-report-dismissals.json`,
    fieldReportPlanVerdicts: `${root}/context/field-report-plan-verdicts.json`,
  };
}

/** The same state in the 7 layout: one folder, `local/`, which one ignore line covers. */
function nextLocalPaths(root) {
  return Object.fromEntries(
    Object.entries(localPaths(root)).map(([key, value]) => [
      key,
      `${root}/local/${value.slice(value.lastIndexOf("/") + 1)}`,
    ]),
  );
}

/**
 * All exports of this module for one pair of roots. Production code uses the constants
 * below. Tests replace the constants with the result for another target root
 * (`packages/cli/src/test-support/kit-root.ts`); there is no option or environment
 * variable for it.
 */
export function kitLayout({ source = SOURCE_ROOT, target = TARGET_ROOT } = {}) {
  const next = target === NEXT_ROOT;
  return {
    KIT_SOURCE_DIR: source,
    KIT_DIR: target,
    KIT_SOURCE_PATHS: Object.freeze(shippedPaths(source)),
    KIT_PATHS: Object.freeze({
      kit: Object.freeze(shippedPaths(target)),
      contract: Object.freeze(next ? nextContractPaths(target) : contractPaths(target)),
      local: Object.freeze(next ? nextLocalPaths(target) : localPaths(target)),
    }),
  };
}

export const { KIT_SOURCE_DIR, KIT_DIR, KIT_SOURCE_PATHS, KIT_PATHS } = kitLayout();
