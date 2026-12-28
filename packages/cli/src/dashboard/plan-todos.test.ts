import { describe, expect, it } from "vitest";
import { parsePlanTodos } from "../../../../dashboard/lib/outcome-ledger.mjs";
import {
  planFrontmatter,
  planTodoRows,
  unquoteScalar,
} from "../../../../dashboard/lib/plan-todos.mjs";
import { validatePlanFrontmatterText } from "../invariants/plan-schema.js";
import { parsePlanFrontmatter } from "../plan-index/plan-index.js";

const plan = (...todos: string[]) =>
  ["---", 'name: "X"', "todos:", ...todos, "isProject: true", "---", "", "# X"].join("\n");

/** Each shape holds the same two to-dos: a (completed) and b (pending). */
const SHAPES: Record<string, string> = {
  template: plan(
    "  - id: a",
    '    content: "A"',
    "    status: completed",
    "  - id: b",
    '    content: "B"',
    "    status: pending",
  ),
  "status before content": plan(
    "  - id: a",
    "    status: completed",
    '    content: "A"',
    "  - id: b",
    "    status: pending",
    '    content: "B"',
  ),
  "keys between content and status": plan(
    "  - id: a",
    '    content: "A"',
    "    max_ticks: 2",
    '    read_scope: ["x"]',
    "    status: completed",
    "  - id: b",
    '    content: "B"',
    "    status: pending",
  ),
  "single quotes, plain text and quoted values": plan(
    "  - id: 'a'",
    "    content: 'A'",
    '    status: "completed"',
    '  - id: "b"',
    "    content: B",
    "    status: pending # next",
  ),
  "block text that holds a status line": plan(
    "- id: a",
    "  content: >-",
    "    A",
    "  status: completed",
    "- id: b",
    "  content: |",
    "    B",
    "    status: completed",
    "  status: pending",
  ),
  "Windows line ends": plan(
    "  - id: a",
    '    content: "A"',
    "    status: completed",
    "  - id: b",
    '    content: "B"',
    "    status: pending",
  ).replaceAll("\n", "\r\n"),
};

describe("plan to-dos: the CLI and Mission Control read the same rows", () => {
  for (const [shape, raw] of Object.entries(SHAPES)) {
    it(shape, () => {
      const expected = [
        { id: "a", status: "completed" },
        { id: "b", status: "pending" },
      ];
      expect(parsePlanTodos(raw)).toEqual(expected);
      expect(parsePlanFrontmatter(raw).todos).toMatchObject(expected);
      const rows = planTodoRows(planFrontmatter(raw));
      expect(unquoteScalar(rows[0]?.fields.content)).toBe("A");
      expect(validatePlanFrontmatterText(raw)).toEqual([]);
    });
  }

  it("ignores nested keys and lists outside todos", () => {
    const raw = plan("  - id: a", "    meta:", "      status: cancelled", "    status: pending");
    expect(parsePlanTodos(raw)).toEqual([{ id: "a", status: "pending" }]);
    const other = "---\nname: x\nlinks:\n  - id: z\n    status: open\ntodos: []\n---\n";
    expect(parsePlanTodos(other)).toEqual([]);
  });

  it("names a to-do that nobody counts", () => {
    const raw = plan("  - id: a", '    content: "A"', "  - id: b", "    status: pending");
    expect(parsePlanTodos(raw)).toEqual([{ id: "b", status: "pending" }]);
    const warnings = validatePlanFrontmatterText(raw);
    expect(warnings.map((w) => w.code)).toEqual(["todo-without-status"]);
    expect(warnings[0]?.message).toMatch(/: a\.$/);
  });
});
