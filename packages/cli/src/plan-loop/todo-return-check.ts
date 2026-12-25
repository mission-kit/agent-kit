/**
 * One worker per to-do in `/run-plan-all`
 * (ADR 2026-12-24_run-plan-all-contract, section 2).
 *
 * Compares the plan's to-do statuses before and after one worker. It reads the
 * plan file, never the worker's claim. A worker may take only its own to-do out
 * of the open state (`pending`, `in_progress`): any other to-do that was
 * completed, cancelled, blocked, removed or reopened rejects the return. A
 * to-do that stays open is dispatched again only up to its limit.
 */

import type { PlanFrontmatterTodo } from "../plan-index/plan-index.js";
import { CONTINUOUS_TODO_ID, isOpenPlanTodo } from "./plan-state.js";

/** Workers one to-do may use when the plan sets no `max_ticks`. */
export const DEFAULT_TODO_DISPATCH_LIMIT = 2;

export type TodoReturnInput = {
  /** To-do the worker was dispatched for. */
  todoId: string;
  /** Every to-do of the plan when the worker was dispatched. */
  before: readonly PlanFrontmatterTodo[];
  /** Plan to-dos after the worker returned. */
  after: readonly PlanFrontmatterTodo[];
  /** Workers dispatched for this to-do so far, this one included (1-based). */
  dispatch: number;
};

export type TodoReturnAction =
  /** The to-do is completed and others are open: clean worker for `nextTodoId`. */
  | "next_todo"
  /** The to-do is still open and under its limit: clean worker for it again. */
  | "retry_todo"
  /** Every to-do is completed or cancelled: the plan is completed. */
  | "plan_completed"
  /** Handled as a malformed summary (Ask `malformed-summary`). */
  | "reject"
  /** Not completed, and no worker can go on: stop (Ask `novel-failure`), never a ship. */
  | "hold"
  /** The to-do used all its workers and is still open (Ask `novel-failure`). */
  | "limit_reached";

export type TodoReturnVerdict = {
  action: TodoReturnAction;
  reason:
    | "todo_completed"
    | "todo_still_open"
    | "no_unfinished_todo"
    | "not_open_before_dispatch"
    | "todo_not_in_plan"
    | "changed_other_todo"
    | "todo_cancelled"
    | "todo_blocked"
    | "plan_has_blocked_todo"
    | "dispatch_limit";
  /** To-dos other than `todoId` that left or re-entered the open state. */
  others: string[];
  nextTodoId?: string;
  /** Dispatch limit of `todoId`. */
  limit: number;
};

/** `max_ticks` of the to-do, else {@link DEFAULT_TODO_DISPATCH_LIMIT}. */
export function todoDispatchLimit(todo: PlanFrontmatterTodo | undefined): number {
  return todo?.maxTicks ?? DEFAULT_TODO_DISPATCH_LIMIT;
}

/**
 * Neither open nor finished (`blocked`, or a status the kit does not know). No
 * worker picks it up, and a plan that holds one is not completed.
 */
export function isBlockedPlanTodo(todo: PlanFrontmatterTodo): boolean {
  return (
    !isOpenPlanTodo(todo) &&
    todo.status !== "completed" &&
    todo.status !== "cancelled" &&
    todo.id !== CONTINUOUS_TODO_ID
  );
}

/** `id:status,id:status`: what `next-todo` prints and `check-return --before` takes. */
export function formatTodoSnapshot(todos: readonly PlanFrontmatterTodo[]): string {
  return todos.map((t) => `${t.id}:${t.status}`).join(",");
}

/** Null when an entry is not `id:status`. */
export function parseTodoSnapshot(raw: string): PlanFrontmatterTodo[] | null {
  const todos: PlanFrontmatterTodo[] = [];
  for (const entry of raw.split(",")) {
    const match = /^\s*(\S+):([^\s:,]+)\s*$/.exec(entry);
    if (!match?.[1] || !match[2]) return null;
    todos.push({ id: match[1], status: match[2] });
  }
  return todos;
}

/**
 * Ids other than `todoId` whose open state changed. A to-do the worker added is
 * fine while it is open; added already closed, it counts as closed by the worker.
 */
function changedOthers({ todoId, before, after }: TodoReturnInput): string[] {
  const was = new Map(before.map((t) => [t.id, isOpenPlanTodo(t)]));
  const now = new Map(after.map((t) => [t.id, isOpenPlanTodo(t)]));
  return [...new Set([...was.keys(), ...now.keys()])].filter(
    (id) =>
      id !== todoId &&
      id !== CONTINUOUS_TODO_ID &&
      (was.get(id) ?? true) !== (now.get(id) ?? false),
  );
}

export function checkTodoReturn(input: TodoReturnInput): TodoReturnVerdict {
  const { todoId, before, after } = input;
  const others = changedOthers(input);
  const todo = after.find((t) => t.id === todoId);
  const limit = todoDispatchLimit(todo);
  const verdict = (
    action: TodoReturnAction,
    reason: TodoReturnVerdict["reason"],
    nextTodoId?: string,
  ): TodoReturnVerdict => ({
    action,
    reason,
    others,
    ...(nextTodoId ? { nextTodoId } : {}),
    limit,
  });

  // Also catches a snapshot taken after the worker ran, which would hide what it changed.
  if (!before.some((t) => t.id === todoId && isOpenPlanTodo(t))) {
    return verdict("reject", "not_open_before_dispatch");
  }
  if (!todo) return verdict("reject", "todo_not_in_plan");
  if (others.length > 0) return verdict("reject", "changed_other_todo");

  if (isOpenPlanTodo(todo)) {
    return input.dispatch < limit
      ? verdict("retry_todo", "todo_still_open", todoId)
      : verdict("limit_reached", "dispatch_limit");
  }
  // Dropping or parking work is the operator's decision, not the worker's.
  if (todo.status === "cancelled") return verdict("hold", "todo_cancelled");
  if (todo.status !== "completed") return verdict("hold", "todo_blocked");

  const next = after.find(isOpenPlanTodo);
  if (next) return verdict("next_todo", "todo_completed", next.id);
  return after.some(isBlockedPlanTodo)
    ? verdict("hold", "plan_has_blocked_todo")
    : verdict("plan_completed", "no_unfinished_todo");
}
