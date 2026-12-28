/**
 * Codex command pointers: `.agents/skills/<name>/SKILL.md`, one per installed
 * `.cursor/commands/<name>.md`, run as `$<name>`. Codex has no project slash commands: its
 * custom prompts are per user and deprecated, and skills are what it documents for a
 * repository. Same pass and same managed-hash ledger as the Claude Code adapters.
 *
 * Other agents read `.agents/skills/` too (Grok Build lists such a skill in place of the
 * `.claude/commands/` file of the same name), so the text also works outside Codex.
 *
 * Commands the model must not start by itself get `agents/openai.yaml`, the file in which
 * Codex reads that rule; the frontmatter key says the same to the other agents.
 */
import { KIT_PATHS } from "../utils/kit-paths.js";
import {
  type ClaudeCommandAdapterResult,
  generateCommandAdapters,
  MODEL_INVOCATION_DISABLED,
  type SourceCommand,
  yamlScalar,
} from "./claude-command-adapters.js";

export const CODEX_SKILLS_DIR_REL = ".agents/skills";

/** In every file rendered here; tells one apart from a skill the user wrote. */
export const CODEX_ADAPTER_MARKER = "only a pointer that Agent Kit writes for Codex";

export function codexSkillRel(commandName: string): string {
  return `${CODEX_SKILLS_DIR_REL}/${commandName}/SKILL.md`;
}

export function codexPolicyRel(commandName: string): string {
  return `${CODEX_SKILLS_DIR_REL}/${commandName}/agents/openai.yaml`;
}

export function renderCodexSkill({ name, description }: SourceCommand): string {
  const invocation = MODEL_INVOCATION_DISABLED.has(name) ? "disable-model-invocation: true\n" : "";
  return `---
name: ${name}
description: ${yamlScalar(description)}
${invocation}---

Read \`${KIT_PATHS.kit.commands}/${name}.md\` in this repository now and follow it exactly. It is the contract for /${name}; this skill is ${CODEX_ADAPTER_MARKER}.

- If that file is missing, stop and say so. Do not guess the contract.
- The text after \`$${name}\` in the message is the command's arguments. Where a contract names another \`/<command>\`, Codex runs it as \`$<command>\`.
- Where it says "Ask questions": use your question tool if this session lets you call one. If not, print one line \`HITL_GATE: <ask-id> | <label 1> | <label 2> | ...\`, then the same labels as one numbered list, and wait for the answer (labels: \`${KIT_PATHS.kit.skillsCore}/hitl-gates/SKILL.md\`).
- Skip or cancel means stop.
- Never \`/git-prod\` without an explicit operator yes.
`;
}

export function renderCodexPolicy({ name }: SourceCommand): string {
  return `# The model never starts $${name} by itself; ${CODEX_ADAPTER_MARKER}.
policy:
  allow_implicit_invocation: false
`;
}

export async function generateCodexSkills(rootDir: string): Promise<ClaudeCommandAdapterResult[]> {
  const skills = await generateCommandAdapters(rootDir, {
    relPath: codexSkillRel,
    render: renderCodexSkill,
  });
  const policies = await generateCommandAdapters(rootDir, {
    relPath: codexPolicyRel,
    render: renderCodexPolicy,
    includes: (name) => MODEL_INVOCATION_DISABLED.has(name),
  });
  return [...skills, ...policies];
}
