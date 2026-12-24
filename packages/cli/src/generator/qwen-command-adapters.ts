/**
 * Qwen Code command pointers: `.qwen/commands/<name>.md`, one per installed
 * `.cursor/commands/<name>.md`. Same pass and same managed-hash ledger as the Claude Code
 * adapters (`claude-command-adapters.ts`); the text is short because Qwen Code often runs a
 * small local model.
 *
 * Commands only, no `.qwen/skills/`: Qwen Code lists project skills as slash commands too, the
 * kit has no command that is only a skill, and its core skills are read by path from the
 * contracts (docs/qwen-code-surface.md).
 */
import { KIT_PATHS } from "../utils/kit-paths.js";
import { QWEN_NAMES_NOTE, qwenCommandName } from "../utils/qwen-commands.js";
import {
  type ClaudeCommandAdapterResult,
  generateCommandAdapters,
  MODEL_INVOCATION_DISABLED,
  type SourceCommand,
  yamlScalar,
} from "./claude-command-adapters.js";

export const QWEN_COMMANDS_DIR_REL = ".qwen/commands";

/** In every rendered pointer; tells one apart from a command the user wrote. */
export const QWEN_ADAPTER_MARKER = "this file is only a pointer for Qwen Code";

export function qwenAdapterRel(commandName: string): string {
  return `${QWEN_COMMANDS_DIR_REL}/${qwenCommandName(commandName)}.md`;
}

export function renderQwenCommandAdapter({ name, description }: SourceCommand): string {
  const invocation = MODEL_INVOCATION_DISABLED.has(name) ? "disable-model-invocation: true\n" : "";
  return `---
description: ${yamlScalar(description)}
${invocation}---

Read \`${KIT_PATHS.kit.commands}/${name}.md\` in this repository now and follow it exactly. It is the contract for /${qwenCommandName(name)}; ${QWEN_ADAPTER_MARKER}.

- If that file is missing, stop and say so. Do not guess the contract.
- Where it says "Ask questions": use \`ask_user_question\` if you have that tool. If not, print one line \`HITL_GATE: <ask-id> | <label 1> | <label 2> | ...\`, then the same labels as one numbered list, and wait for the answer (labels: \`${KIT_PATHS.kit.skillsCore}/hitl-gates/SKILL.md\`).
- Skip or cancel means stop.
- Never \`/git-prod\` without an explicit operator yes.
- ${QWEN_NAMES_NOTE}
`;
}

export function generateQwenCommandAdapters(
  rootDir: string,
): Promise<ClaudeCommandAdapterResult[]> {
  return generateCommandAdapters(rootDir, {
    relPath: qwenAdapterRel,
    render: renderQwenCommandAdapter,
  });
}
