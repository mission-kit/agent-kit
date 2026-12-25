---
description: "Check a release or a bug report against what the changelog claims: the install path, the tests and what actually changed."
---

# Command: /qa

## Goal

Test a **release**, **reproduce a bug**, or check that CHANGELOG feat/fix/chore claims work (install journey included). Consumers get this slash with L0. Playbook: [qa skill](https://github.com/mission-kit/agent-kit/blob/main/.cursor/skills/core/qa/SKILL.md). HITL: [hitl-gates](https://github.com/mission-kit/agent-kit/blob/main/.cursor/skills/core/hitl-gates/SKILL.md). ADR: `2026-09-16_qa-l0-slash-no-new-agent.md`.

## Hard stops (kit failure if skipped)

1. **No new L0 agent.** Do not add `qa-engineer.md`. `test-suites` stays L1 pack `quality`; Task-dispatch it when present, else run `readiness.json` / profile `testCommands` in-session.
2. **One checkout per run.** Refuse to implement or install into a second repo. Ask before leaving the invocation root.
3. **Report, do not silent-fix.** Pass/fail with evidence. Residuals go through `/backlog-add`. Never invent Field Report cards for `/qa`.
4. **Not** `/plan-external-review` or `/plan-review-triage` (plan audits) and **not** `/dogfood` (inbox).
5. **Never `/git-prod`.** Never commit secrets. Landing stamp is factory-only (`HOSTINGER_API_TOKEN`).
6. **Verdicts come from runner output read in this run.** Each claim is `proven`, `partly proven` or `not proven`. Zero tests executed, or all skipped, is `not proven`, even with exit code 0. Rules: [Verdict rules](https://github.com/mission-kit/agent-kit/blob/main/.cursor/skills/core/qa/SKILL.md#verdict-rules).

## Ask labels

| Gate | Labels |
|------|--------|
| Mode (when ambiguous) | `QA this release` / `Repro this bug` / `Claims only` / `Cancel` |
| Scratch install | `Use a scratch git repo` / `QA this checkout only` / `Cancel` |

Numbered-list fallback is **path 1** when Ask questions is missing. Skipped or cancelled means stop.

## Procedure

1. Broad Intake (Plans = index + HANDOFF only). Ask for missing version, symptom, or checkout.
2. Build the claim matrix from CHANGELOG (public feat/fix/chore; factory private Changed when this is the factory). Docs are indicative.
3. Run the journey and tests the case needs. Read the output, then set one verdict per claim. Hygiene-strip the report.
4. Return the verdicts with evidence. The overall result is pass only when every claim is `proven`. Enqueue residuals via `/backlog-add`. Stop.
