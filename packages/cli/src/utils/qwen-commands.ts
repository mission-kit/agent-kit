/**
 * Names the kit's slash commands have in Qwen Code. A project command replaces a Qwen Code
 * built-in of the same name, so the two that would do that are written under another name
 * (ADR 2026-08-13_claude-cli-kit-load-bootstrap.md, Amend 2026-12-23, point 2).
 */
const QWEN_COMMAND_NAMES: Readonly<Record<string, string>> = {
  summary: "agent-kit-summary",
  update: "agent-kit-update",
};

export function qwenCommandName(name: string): string {
  return QWEN_COMMAND_NAMES[name] ?? name;
}

/** For text the kit's contracts share with other agents, where the short names stand. */
export const QWEN_NAMES_NOTE = `In Qwen Code the kit's ${Object.keys(QWEN_COMMAND_NAMES)
  .map((name) => `\`/${name}\``)
  .join(" and ")} are ${Object.values(QWEN_COMMAND_NAMES)
  .map((name) => `\`/${name}\``)
  .join(" and ")}; the short names are Qwen Code's own commands.`;

/** `/update` as the person at this terminal has to type it: Qwen Code marks its shell tool. */
export function kitSlash(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return `/${env.QWEN_CODE_SESSION_ID ? qwenCommandName(name) : name}`;
}
