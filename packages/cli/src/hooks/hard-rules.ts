import { KIT_PATHS } from "../utils/kit-paths.js";
import { QWEN_NAMES_NOTE } from "../utils/qwen-commands.js";

/** Hint for a task switch; session start leaves it out with `usageHints: false`. */
export const FRESH_SESSION_HINT =
  "When a plan ends and the next work is another plan, print one line: HANDOFF saved. Start the next plan in a fresh session (`/clear` in Claude Code, a new chat elsewhere).";

/** Shared session hard rules injected on sessionStart (deny/annotate only; no stop). */
export const HARD_RULES = `# Agent Kit session hard rules (manual mode default)

1. **One phase per chat.** Finish the current phase (or one to-do if the phase is huge), update \`${KIT_PATHS.contract.handoff}\`, then STOP and ask the user before starting the next phase. ${FRESH_SESSION_HINT}
2. **Do not burn the window.** Never run an entire multi-phase plan in one conversation unless the user explicitly ran \`/run-plan\` (or a deprecated alias \`/run-plan-loop\` / \`/run-plan-orchestrated\`).
3. **Context questions are not optional.** If the user asks about context / contexto / window size, run the context-guardian protocol: warn, offer handoff, do NOT dismiss with "it's fine" and keep coding.
4. **Read HANDOFF first** when resuming. Do not restart the plan from scratch.
5. **Git:** suggest \`/git-staging\` after a phase with a diff; never \`/git-prod\` without explicit confirmation. A \`/run-plan-all\` queue confirm with Ship auth \`per-plan-release\` is that confirmation for one ship per completed plan.
6. **HITL slash commands win.** When waiting for confirmation on \`/git-staging\` or \`/git-prod\` (or similar), do not divert to continue-plan / phase-boundary chatter; stay on that routine until the user answers.
7. **\`/start-project\` is plan bootstrap, not execute.** Broad Intake Review first, then two gates: (A) single composite question (with active plan: backlog+write / park+write / modify / cancel; without: write / write+backlog (\`Write plan and add to backlog\`) / modify / cancel): approve/write the plan file only, (B) approve the first unit. Goal text in the same message is NOT permission to edit product files. Never "create plan and start Phase 1" in one turn. If HANDOFF already has an active plan, disposition is merged into Gate A composite options; never park silently. Gates use Ask questions per \`${KIT_PATHS.kit.skillsCore}/hitl-gates/SKILL.md\` and \`${KIT_PATHS.kit.rules}/hitl-ask-questions.mdc\`. Fallback: numbered list is path 1.
8. **\`/continue-plan\` waits for yes.** Summarize next \`[to-do-id]\`, then stop until the user confirms before editing.
9. **\`/run-plan-all\` is a pure orchestrator.** After the confirm queue Ask, dispatch one Task subagent per to-do, one at a time (each runs one \`/run-plan\` tick and exits). Do not implement to-dos in the orchestrator window. When Ship auth is \`per-plan-release\`, this window ships one release after each completed plan and waits until it is Done before the next plan. \`Run plans only\` does not ship. A red public sync stops the queue.
10. **Backlog CRUD never activates.** \`/backlog-add\` enqueues (Broad Intake + write Ask + plan file + HANDOFF Backlog) without park, activate, or Gate B. \`/backlog-edit\` / \`/backlog-delete\` / \`/backlog-cancel\` require Ask confirm before mutate; delete archives from Backlog, cancel is soft in place. No Field Report cards for routine backlog CRUD.
11. **HANDOFF machine fields are bullet fields, not \`##\` headings.** Mission Control parses \`- **Plan:**\`, \`- **Backlog plans:**\`, \`- **Parked plans:**\`, \`- **Run queue:**\` (etc.). Canonical Plan: \`- **Plan:** \\\`name.plan.md\\\`\` or \`none\`. Nested backlog/parked rows: \`- \\\`other.plan.md\\\`\`. Never invent \`## Backlog plans\` / \`## Parked plans\` / \`## Run queue\` headings in place of those fields (Checklist / Current mission go empty or idle).
12. **Plans inventory is index + HANDOFF.** \`/continue-plan\`, \`/run-plan-all\`, and Broad Intake read \`${KIT_PATHS.local.planIndex}\` and \`${KIT_PATHS.contract.handoff}\` only. Do not glob \`${KIT_PATHS.contract.plans}/*.plan.md\`. Named single-file reads of a known basename remain OK. Delegation stays (ADR \`decisions/2026-07-26_command-orchestration-delegation-pattern.md\`).`;

/**
 * HITL contract for a pi session (ADR 2026-11-28_pi-harness-interactive-surface-extension,
 * point 6), added after the hard rules when `agent-kit hook session-start --format pi` runs.
 * pi has no structured question tool, and it loads the repository's CLAUDE.md, whose HITL line
 * names Claude Code's question tool; this section tells the agent which path applies in pi.
 */
export const PI_HOST_HITL = `## Host: pi (HITL is the numbered list)

This session runs in pi, which has no structured question tool. Wherever these rules, a slash command, a skill, AGENTS.md or CLAUDE.md say to confirm or ask through Ask questions, an Ask or a question tool, use the numbered-list fallback instead: print one line \`HITL_GATE: <ask-id> | <label 1> | <label 2> | ...\` immediately followed by the same labels as one numbered list, one list per message, then WAIT for the operator's answer (ask-id and labels: \`${KIT_PATHS.kit.skillsCore}/hitl-gates/SKILL.md\`). Skip or cancel means stop. Never \`/git-prod\` without the operator's explicit yes.`;

/**
 * HITL contract for a Qwen Code session (`--format qwen`), added after the hard rules. Qwen Code
 * loads AGENTS.md; its question tool is `ask_user_question`, absent from some runs, so the
 * numbered list stays the fallback.
 */
export const QWEN_HOST_HITL = `## Host: Qwen Code (HITL)

This session runs in Qwen Code. Wherever these rules, a slash command, a skill or AGENTS.md say to confirm or ask through Ask questions, an Ask or a question tool, use \`ask_user_question\` when it is in your tool list, with the labels exactly as given. Otherwise print one line \`HITL_GATE: <ask-id> | <label 1> | <label 2> | ...\` immediately followed by the same labels as one numbered list, one list per message, then WAIT for the operator's answer (ask-id and labels: \`${KIT_PATHS.kit.skillsCore}/hitl-gates/SKILL.md\`). Skip or cancel means stop. Never \`/git-prod\` without the operator's explicit yes.

${QWEN_NAMES_NOTE}`;

/**
 * HITL contract for a Codex session (`--format codex`), added after the hard rules. Codex offers
 * its question tool in Plan mode only, and runs the kit's commands as skills.
 */
export const CODEX_HOST_HITL = `## Host: Codex (HITL)

This session runs in Codex. Wherever these rules, a kit command, a skill or AGENTS.md say to confirm or ask through Ask questions, an Ask or a question tool, use \`request_user_input\` when this mode lets you call it, with the labels exactly as given. Otherwise print one line \`HITL_GATE: <ask-id> | <label 1> | <label 2> | ...\` immediately followed by the same labels as one numbered list, one list per message, then WAIT for the operator's answer (ask-id and labels: \`${KIT_PATHS.kit.skillsCore}/hitl-gates/SKILL.md\`). Skip or cancel means stop. Never \`/git-prod\` without the operator's explicit yes.

The kit's slash commands are skills here: \`/handoff\` is \`$handoff\`. When you tell the operator to run one, write it with \`$\`.`;

// EXT-202: hint stays unconditional; /dogfood is an L0 artifact (EXT-201), so
// consumers receive the command file and the inbox copy is accurate without a
// lane-conditional guard (EXT-212 documents that resolution).
export const DOGFOOD_INBOX_HINT = `## Dogfood inbox

Unprocessed files are listed under \`dogfood/README.md\` (factory) or \`${KIT_PATHS.local.dogfood}/README.md\` (consumer). To file a new note, use \`/dogfood <topic> [summary]\`. Follow the ingest ritual (detect → analyze → memory WRITE → triage). Do not auto-start analysis unless the user asks.`;

// Colony exports COLONY_HOST_CLI into its terminal tabs and agent runs; the
// request waits for the operator's click on an approval card in Colony.
export const COLONY_HOST_HINT =
  '**Colony host:** git/forge actions you may not run yourself (merge a PR, rerun failed checks, push a branch) go through `"$COLONY_HOST_CLI" request merge-pr <N> | rerun-checks <run-id>|--pr <N> | push-branch [<branch>] [--reason "..."]`; it waits for the operator\'s click in Colony (exit 0 done, 2 denied: final, 3 failed, 4 timeout).';

export const UPDATE_CHECK_NUDGE = `## Agent Kit update available

Installed **v{installed}**; latest public **v{latest}**.

This is an advisory only (no files were changed). To apply, run \`/update\` and confirm via Ask questions. Bare \`agent-kit update\` is an explicit operator invoke, not a background job.`;

export const CURSOR_AWARENESS_NUDGE = `## Grok Build update awareness

A newer Grok Build release than the stored baseline, with advisory gaps vs \`docs/cursor-native-audit.md\` (check-only; no apply; no Field Reports).

Run \`/cursor-update-awareness\` (or \`agent-kit cursor-awareness --check\`) and confirm routing via Ask → \`/backlog-add\` or \`/dogfood\`.`;

export const PUBLIC_INBOUND_NUDGE = `## Public inbound radar

Open issues or pull requests on the public mirror \`mission-kit/agent-kit\` (formerly \`agent-kit-startup/agent-kit\`; inspect-only; no merge/close).

Run \`/public-inbound-radar\` (or \`agent-kit public-inbound-radar --json\`) and confirm routing via Ask → \`/backlog-add\`, Memory WRITE, \`/dogfood\`, \`/public-issue-triage\`, or Dismiss. Dependabot is one batch.`;
