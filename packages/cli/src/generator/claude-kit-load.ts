import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isFactoryCheckout } from "../installs/inspect.js";
import { isRealWriteTargetContained, resolveContained } from "../lifecycle/paths.js";
import { ensureDir, fileExists, replaceFile } from "../utils/fs.js";
import { KIT_PATHS } from "../utils/kit-paths.js";
import { CLAUDE_HITL_FALLBACK } from "./claude-command-adapters.js";

export const CLAUDE_MD_REL = "CLAUDE.md";
export const AGENT_KIT_COMMAND_REL = ".claude/commands/agent-kit.md";

/**
 * Section `renderClaudeMd()` carried from 2026-08-26 until the ADR
 * 2026-08-13_claude-cli-kit-load-bootstrap.md Amend 2026-12-19 (point 4) dropped
 * it. Only this one text was ever shipped. It is the factory's own rule, so the
 * factory root `CLAUDE.md` keeps it. Do not edit: `update
 * --remove-claude-commit-section` matches it exactly.
 */
export const SHIPPED_COMMIT_SECTION = `## Commit messages

Never append \`Co-Authored-By: Claude ...\` or \`Claude-Session: https://claude.ai/code/...\` (or any session-ID trailer) to commit messages, PR descriptions, or PR bodies in this repo. This overrides the harness's default git-commit template. Plain Conventional Commits messages only.`;

export interface ClaudeKitLoadArtifactResult {
  relativePath: string;
  status: "applied" | "skipped-customized";
}

export function renderClaudeMd(): string {
  return `# Agent Kit (Claude Code)

This repository uses Agent Kit / Mission Control. Before rediscovering the tree, read the shared sources of truth (paths below are pointers; do not treat this file as a second rulebook).

## Read first

1. \`AGENTS.md\` - cross-IDE contract
2. \`${KIT_PATHS.contract.projectContext}\` - verified repository facts (derived; prefer code, tests, SHAs when docs conflict)
3. \`${KIT_PATHS.contract.handoff}\` - if present: active plan, next to-do, queue fields
4. \`${KIT_PATHS.kit.commands}/\` - slash catalog (Cursor). Follow the same HITL contracts here.

Mid-session refresh: \`/agent-kit\`.

## HITL

${CLAUDE_HITL_FALLBACK} Skip or cancel means stop. Never \`/git-prod\` without an explicit operator yes.

## Non-goals

Do not clone other Cursor hooks (Claude gets only the SessionStart context and PreToolUse(Bash) guard hooks; \`agent-kit launch\` and \`agent-kit statusline\` are CLI commands, not hooks); never \`/git-prod\` from a headless tick.
`;
}

export function renderAgentKitCommand(): string {
  return `---
description: Load Agent Kit session context (HANDOFF, project-context, commands). Manual refresh only.
disable-model-invocation: true
---

Read these files if they exist. Prefer a one-shot ASCII Mission Control snapshot over a plain HANDOFF paraphrase.

1. Run \`agent-kit mission-control --once\` (or \`npx @dadado/agent-kit-cli mission-control --once\`) in the project root and paste the stdout frame as the snapshot. Do not start a live loop: Claude Code cannot sustain one across turns.
2. If that command is missing or fails, fall back to reading:
   - \`AGENTS.md\`
   - \`${KIT_PATHS.contract.projectContext}\`
   - \`${KIT_PATHS.contract.handoff}\`
   - The plan file named in HANDOFF \`- **Plan:**\` under \`${KIT_PATHS.contract.plans}/\`

If HANDOFF is missing, say so and point at \`/agent-kit-onboard\` or \`/start-project\` rather than inventing a plan.

HITL: numbered-list fallback for Ask questions labels. Never \`/git-prod\` from this skill.

Non-goals: not audits / \`/plan-external-review\`, not a second tick dialect, not Cursor hook clones beyond the SessionStart and PreToolUse(Bash) adapters, not a continuous TUI loop.
`;
}

async function writeUnlessExists(
  rootDir: string,
  relativePath: string,
  content: string,
): Promise<ClaudeKitLoadArtifactResult> {
  const target = path.join(rootDir, relativePath);
  if (await fileExists(target)) {
    return { relativePath, status: "skipped-customized" };
  }
  // A dangling link, or a linked `.claude/`: the file would land outside the project.
  if (!(await isRealWriteTargetContained(rootDir, target))) {
    return { relativePath, status: "skipped-customized" };
  }
  await ensureDir(path.dirname(target));
  await writeFile(target, content, "utf8");
  return { relativePath, status: "applied" };
}

/** Always emit (not detectIde). Skip each path independently when the consumer already has a file. */
export async function generateClaudeKitLoadArtifacts(
  rootDir: string,
): Promise<ClaudeKitLoadArtifactResult[]> {
  return Promise.all([
    writeUnlessExists(rootDir, CLAUDE_MD_REL, renderClaudeMd()),
    writeUnlessExists(rootDir, AGENT_KIT_COMMAND_REL, renderAgentKitCommand()),
  ]);
}

/** Extent of the "## Commit messages" section: up to the next H1/H2, or the end. */
function findCommitSection(content: string): { start: number; end: number } | null {
  const heading = /^## Commit messages[ \t]*\r?$/m.exec(content);
  if (!heading) return null;
  const bodyStart = heading.index + heading[0].length;
  const next = /^#{1,2} /m.exec(content.slice(bodyStart));
  return { start: heading.index, end: next ? bodyStart + next.index : content.length };
}

export type CommitSectionPlan =
  | { status: "absent" }
  | { status: "shipped"; content: string }
  | { status: "differs"; section: string };

/**
 * `shipped`: the section is exactly the kit's text; `content` is the file without
 * it. `differs`: it still carries the kit's trailer rule, but was changed. A
 * section with no trace of that rule is the consumer's own and reads as absent.
 */
export function planCommitSectionRemoval(content: string): CommitSectionPlan {
  const extent = findCommitSection(content);
  if (!extent) return { status: "absent" };
  const section = content.slice(extent.start, extent.end).replace(/(\r?\n)+$/, "");
  if (section !== SHIPPED_COMMIT_SECTION) {
    return /Claude-Session:|Co-Authored-By: Claude/.test(section)
      ? { status: "differs", section }
      : { status: "absent" };
  }
  const before = content.slice(0, extent.start);
  const after = content.slice(extent.end);
  return { status: "shipped", content: after ? before + after : before.replace(/\n+$/, "\n") };
}

export interface CommitSectionMigration {
  /** Paths written, relative to the project root. */
  written: string[];
  /** One line for the log; absent when there is nothing to say. */
  message?: string;
}

/**
 * `update --remove-claude-commit-section` only: drop the shipped section from a
 * consumer `CLAUDE.md`. Without that flag `update` never calls this, so the
 * section stays (ADR 2026-08-13_claude-cli-kit-load-bootstrap.md, Amend
 * 2026-12-21). The flag beats the L3 protected listing and nothing else: a
 * changed section, a symlinked file and the kit's own repository are left as
 * they are, with one line saying why.
 */
export async function migrateClaudeMdCommitSection(
  rootDir: string,
): Promise<CommitSectionMigration> {
  const target = resolveContained(rootDir, CLAUDE_MD_REL);
  const content = await readFile(target, "utf8").catch(() => null);
  const plan = content === null ? null : planCommitSectionRemoval(content);
  const kept = (reason: string): CommitSectionMigration => ({
    written: [],
    message: `${CLAUDE_MD_REL}: the "Commit messages" section was not removed: ${reason}.`,
  });
  if (plan === null || plan.status === "absent") return kept("there is no such section");
  if (await isFactoryCheckout(rootDir)) return kept("this is the kit's own repository");
  if (plan.status === "differs") {
    return kept("it differs from the text an earlier kit version wrote");
  }
  if (!(await isRealWriteTargetContained(rootDir, target))) return kept("it is behind a symlink");
  await replaceFile(target, plan.content);
  return {
    written: [CLAUDE_MD_REL],
    message: `${CLAUDE_MD_REL}: removed the "Commit messages" section an earlier kit version wrote (--remove-claude-commit-section).`,
  };
}
