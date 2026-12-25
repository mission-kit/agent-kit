import { describe, expect, it } from "vitest";
import { type PlanFrontmatterTodo, parsePlanFrontmatter } from "../plan-index/plan-index.js";
import {
  checkTodoReturn,
  DEFAULT_TODO_DISPATCH_LIMIT,
  formatTodoSnapshot,
  parseTodoSnapshot,
} from "./todo-return-check.js";

const todos = (statuses: Record<string, string>, maxTicks?: number): PlanFrontmatterTodo[] =>
  Object.entries(statuses).map(([id, status]) => ({
    id,
    status,
    ...(maxTicks ? { maxTicks } : {}),
  }));

describe("checkTodoReturn", () => {
  const before = todos({ a: "completed", b: "in_progress", c: "pending" });
  const base = { todoId: "b", before, dispatch: 1 };
  const check = (after: Record<string, string>, from = before) =>
    checkTodoReturn({ ...base, before: from, after: todos(after) });

  it("own to-do completed: next open to-do, or plan completed when every one is finished", () => {
    expect(check({ a: "completed", b: "completed", c: "pending" })).toMatchObject({
      action: "next_todo",
      others: [],
      nextTodoId: "c",
    });
    expect(
      check({ a: "cancelled", b: "completed" }, todos({ a: "cancelled", b: "pending" })),
    ).toMatchObject({ action: "plan_completed" });
  });

  it("rejects any other to-do that left the open state, or was removed", () => {
    for (const own of ["completed", "in_progress", "cancelled"]) {
      for (const c of ["completed", "cancelled", "blocked", "done"]) {
        expect(check({ a: "completed", b: own, c })).toMatchObject({
          action: "reject",
          reason: "changed_other_todo",
          others: ["c"],
        });
      }
      expect(check({ a: "completed", b: own }).others).toEqual(["c"]);
    }
  });

  it("rejects a reopened to-do and one added already closed; an added open one is fine", () => {
    expect(check({ a: "pending", b: "completed", c: "pending" }).others).toEqual(["a"]);
    const added = (d: string) => check({ a: "completed", b: "completed", c: "pending", d });
    expect(added("completed").others).toEqual(["d"]);
    expect(added("pending").action).toBe("next_todo");
  });

  it("rejects a removed own to-do and a snapshot taken after the worker", () => {
    expect(check({ a: "completed", c: "pending" }).reason).toBe("todo_not_in_plan");
    const after = { a: "completed", b: "completed", c: "cancelled" };
    expect(check(after, todos(after))).toMatchObject({
      action: "reject",
      reason: "not_open_before_dispatch",
    });
  });

  it("own to-do cancelled or blocked holds the plan, also when it was the last one", () => {
    const last = todos({ a: "completed", b: "pending" });
    for (const [status, reason] of [
      ["cancelled", "todo_cancelled"],
      ["blocked", "todo_blocked"],
    ] as const) {
      expect(check({ a: "completed", b: status, c: "pending" })).toMatchObject({
        action: "hold",
        reason,
      });
      expect(check({ a: "completed", b: status }, last)).toMatchObject({ action: "hold", reason });
    }
  });

  it("a plan with a to-do that was already blocked is not completed", () => {
    const from = todos({ a: "blocked", b: "pending" });
    expect(check({ a: "blocked", b: "completed" }, from)).toMatchObject({
      action: "hold",
      reason: "plan_has_blocked_todo",
    });
    // The continuous dogfood to-do never counts as plan work.
    expect(
      check(
        { "dogfood-poc": "pending", b: "completed" },
        todos({ "dogfood-poc": "in_progress", b: "pending" }),
      ).action,
    ).toBe("plan_completed");
  });

  it("the snapshot round-trips; anything else is refused", () => {
    expect(parseTodoSnapshot(formatTodoSnapshot(before))).toEqual(before);
    for (const raw of ["", "none", "a,b", "a:completed,b"]) {
      expect(parseTodoSnapshot(raw), raw).toBeNull();
    }
  });

  it("an open to-do is retried up to max_ticks, or 2 without it", () => {
    const open = { a: "completed", b: "in_progress", c: "pending" };
    const at = (dispatch: number, maxTicks?: number) =>
      checkTodoReturn({ ...base, dispatch, after: todos(open, maxTicks) }).action;
    expect(DEFAULT_TODO_DISPATCH_LIMIT).toBe(2);
    expect([at(1), at(2), at(3)]).toEqual(["retry_todo", "limit_reached", "limit_reached"]);
    expect([at(1, 1), at(2, 3), at(3, 3)]).toEqual([
      "limit_reached",
      "retry_todo",
      "limit_reached",
    ]);
    expect(at(Number.NaN)).toBe("limit_reached");
  });

  it("reads max_ticks from the plan before or after status; an invalid value is ignored", () => {
    const plan = [
      "---",
      "todos:",
      "  - id: a",
      "    max_ticks: 3",
      "    status: pending",
      "  - id: b",
      "    status: pending",
      "    max_ticks: 1 # once",
      "  - id: c",
      "    status: pending",
      "    max_ticks: 0",
      "---",
    ].join("\n");
    expect(parsePlanFrontmatter(plan).todos.map((t) => t.maxTicks)).toEqual([3, 1, undefined]);
  });
});
