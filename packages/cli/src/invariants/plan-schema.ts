/** Lightweight plan frontmatter checks (advisory). */
import { planFrontmatter, planTodoRows } from "../../../../dashboard/lib/plan-todos.mjs";
import { KIT_PATHS } from "../utils/kit-paths.js";

export interface PlanWarning {
  code: string;
  message: string;
  cite: string;
}

const CITE = `agent-kit validate plan (${KIT_PATHS.kit.templates}/plan.md)`;

export function validatePlanFrontmatterText(text: string): PlanWarning[] {
  const warnings: PlanWarning[] = [];
  const block = planFrontmatter(text);
  if (!block) {
    warnings.push({
      code: "missing-frontmatter",
      message: "Plan file has no YAML frontmatter block.",
      cite: CITE,
    });
    return warnings;
  }
  if (!/^todos:\s*$/m.test(block) && !/^todos:\s*\[/m.test(block)) {
    // Allow todos: with list items under it
    if (!/^todos:/m.test(block)) {
      warnings.push({
        code: "missing-todos",
        message: "Plan frontmatter has no `todos:` key.",
        cite: CITE,
      });
    }
  }
  if (!/^name:\s*\S+/m.test(block)) {
    warnings.push({
      code: "missing-name",
      message: "Plan frontmatter has no `name:` key.",
      cite: CITE,
    });
  }
  // Indent-tolerant, matching plan-index.ts's `/^\s*- id:/`: the canonical
  // `.cursor/context/templates/plan.md` frontmatter indents `todos:` items by
  // two spaces, so a column-0-only regex flags a plan written by the book.
  const hasTodoItem = /^\s*- id:\s*\S+/m.test(block);
  if (/^todos:/m.test(block) && !hasTodoItem && !/^todos:\s*\[\s*\]/m.test(block)) {
    warnings.push({
      code: "empty-todos",
      message: "Plan frontmatter `todos:` has no `- id:` items.",
      cite: CITE,
    });
  }
  // A row that no reader can count is dropped without a trace, so it is named here.
  const unread = planTodoRows(block)
    .filter((row) => !row.status)
    .map((row) => row.id);
  if (unread.length > 0) {
    warnings.push({
      code: "todo-without-status",
      message: `To-dos without \`status:\` are not counted by the CLI or Mission Control: ${unread.join(", ")}.`,
      cite: CITE,
    });
  }
  return warnings;
}
