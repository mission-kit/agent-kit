import { installTargetOf } from "../registry/paths.js";
import { KIT_PATHS, KIT_SOURCE_PATHS } from "../utils/kit-paths.js";

/**
 * L0 core artifacts (layers-spec). Copied on `install` / refreshed on `update`
 * unless the target path is protected (L3).
 */
export interface L0Artifact {
  /** Path relative to the registry (kit) root. */
  source: string;
  /** Path relative to the project root (`installTargetOf`). */
  target: string;
}

const SRC = KIT_SOURCE_PATHS;

/** A string is a registry source; `installTargetOf` gives its target. */
const L0_ROWS: readonly (string | L0Artifact)[] = [
  // Rules
  `${SRC.rules}/cursor-plan-handoff.mdc`,
  `${SRC.rules}/context-guardian.mdc`,
  `${SRC.rules}/cursor-skills-git-workflow.mdc`,
  `${SRC.rules}/cursor-skills-general.mdc`,
  `${SRC.rules}/ux-tone.mdc`,
  `${SRC.rules}/agent-output-hygiene.mdc`,
  `${SRC.rules}/docs-professional-standard.mdc`,
  `${SRC.rules}/memory-loop.mdc`,
  `${SRC.rules}/hitl-ask-questions.mdc`,
  `${SRC.skillsCore}/hitl-gates/SKILL.md`,
  `${SRC.skillsCore}/hitl-gates/procedures.md`,
  `${SRC.skillsCore}/hitl-gates/run-plan-tick-contract.md`,
  `${SRC.skillsCore}/hitl-gates/start-project-intake.md`,
  `${SRC.skillsCore}/hitl-gates/run-plan-all-queue.md`,
  `${SRC.skillsCore}/hitl-gates/run-plan-all-no-task.md`,
  `${SRC.skillsCore}/hitl-gates/pending-ticket.md`,
  `${SRC.skillsCore}/hitl-gates/promote-merge-wait.md`,
  `${SRC.skillsCore}/qa/SKILL.md`,
  `${SRC.skillsCore}/dashboard-broadcast/SKILL.md`,
  `${SRC.skillsCore}/forge-roadmap-sync/SKILL.md`,
  `${SRC.skillsCore}/plan-review-triage/procedure.md`,
  `${SRC.skillsCore}/plan-external-review/procedure.md`,
  `${SRC.skillsCore}/agent-kit-onboard/procedure.md`,
  `${SRC.skillsCore}/field-report-resolve/procedure.md`,
  `${SRC.skillsCore}/backlog-add/procedure.md`,
  {
    source: "registry/rules/git-secrets-safety.mdc",
    target: `${KIT_PATHS.kit.rules}/git-secrets-safety.mdc`,
  },
  `${SRC.rules}/config-secret-hygiene.mdc`,
  // Commands
  `${SRC.commands}/start-project.md`,
  `${SRC.commands}/backlog-add.md`,
  `${SRC.commands}/backlog-edit.md`,
  `${SRC.commands}/backlog-delete.md`,
  `${SRC.commands}/backlog-cancel.md`,
  `${SRC.commands}/cancel-plan.md`,
  `${SRC.commands}/archive-plan.md`,
  `${SRC.commands}/agent-kit-onboard.md`,
  `${SRC.commands}/continue-plan.md`,
  `${SRC.commands}/run-plan.md`,
  `${SRC.commands}/hotfix.md`,
  `${SRC.commands}/run-plan-all.md`,
  // Deprecated aliases of /run-plan (kept so existing references keep working)
  `${SRC.commands}/run-plan-loop.md`,
  `${SRC.commands}/run-plan-orchestrated.md`,
  `${SRC.commands}/handoff.md`,
  `${SRC.commands}/summary.md`,
  `${SRC.commands}/dashboard.md`,
  `${SRC.commands}/dashboard-broadcast.md`,
  `${SRC.commands}/git-staging.md`,
  `${SRC.commands}/git-prod.md`,
  // Factory landing wraps: keep `.cursor/commands/kit-staging.md` and
  // `kit-prod.md` on disk. They are not consumer L0 (surface diet).
  `${SRC.commands}/plan-external-review.md`,
  `${SRC.commands}/plan-review-triage.md`,
  `${SRC.commands}/field-report-resolve.md`,
  `${SRC.commands}/dogfood.md`,
  `${SRC.commands}/review-pack.md`,
  `${SRC.commands}/resolve-conflicts.md`,
  // Factory-only: `.cursor/commands/public-issue-triage.md` and
  // `.cursor/commands/public-inbound-radar.md` are intentionally omitted from
  // L0 (and excluded from public-sync). See ADRs
  // 2026-08-05_factory-only-public-issue-triage-command.md and
  // 2026-09-24_public-inbound-radar.md.
  `${SRC.commands}/cursor-update-awareness.md`,
  `${SRC.commands}/qa.md`,
  `${SRC.commands}/update.md`,
  // Context (templates + example config; private config.json is not L0)
  `${SRC.templates}/plan-external-review-prompt.md`,
  `${SRC.templates}/plan.md`,
  `${SRC.templates}/context-pack.md`,
  `${SRC.templates}/task-brief.md`,
  `${SRC.templates}/command-worker-prompt.md`,
  `${SRC.templates}/handoff.md`,
  `${SRC.templates}/adr.md`,
  `${SRC.templates}/plan-monitor.md`,
  `${SRC.templates}/memory-entry.md`,
  SRC.configExample,
  // Scripts (canonical launchers; consumers never receive repo-root scripts/)
  `${SRC.scripts}/plan-external-review.sh`,
  `${SRC.scripts}/field-report-cadence-bump.sh`,
  `${SRC.scripts}/run-plan-all-consolidate.sh`,
  // Secrets gate (structural)
  `${SRC.hooksPreCommit}/check-secrets.sh`,
  // Native Cursor agent hooks (thin adapters -> agent-kit CLI)
  SRC.hooksConfig,
  `${SRC.hooksAgent}/resolve-agent-kit.sh`,
  `${SRC.hooksAgent}/session-start.sh`,
  `${SRC.hooksAgent}/pre-compact.sh`,
  `${SRC.hooksAgent}/guard-shell.sh`,
  `${SRC.hooksAgent}/after-edit-schema.sh`,
  `${SRC.hooksAgent}/secrets-prompt.sh`,
  // Git spine docs at project root (not a nested agent-kit/ copy)
  "autogit/gitupdate.md",
  "autogit/plan-routine.md",
  // Signature gate script: the staging/prod routines run
  // `sh git-hooks/prepare-commit-msg --check -`, so the file must exist in the
  // checkout. Installing it into .git/hooks stays optional (issue #89).
  "git-hooks/prepare-commit-msg",
];

export const L0_ARTIFACTS: readonly L0Artifact[] = L0_ROWS.map((row) =>
  typeof row === "string" ? { source: row, target: installTargetOf(row) } : row,
);
