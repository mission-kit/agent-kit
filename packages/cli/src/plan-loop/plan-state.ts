import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  extractHandoffNamedPlans,
  HANDOFF_REL,
  namedPlanCandidatePaths,
  type PlanFrontmatterTodo,
  parsePlanFrontmatter,
} from "../plan-index/plan-index.js";
import { fileExists } from "../utils/fs.js";
import { KIT_PATHS } from "../utils/kit-paths.js";

/** Continuous dogfood to-do: never counted as plan work (matches scripts/plan-loop.sh awk). */
export const CONTINUOUS_TODO_ID = "dogfood-poc";

/** Pending or in_progress, {@link CONTINUOUS_TODO_ID} excluded. */
export function isOpenPlanTodo(todo: PlanFrontmatterTodo): boolean {
  return (
    (todo.status === "pending" || todo.status === "in_progress") && todo.id !== CONTINUOUS_TODO_ID
  );
}

/** Count pending/in_progress to-dos in plan frontmatter (dogfood-poc skipped). */
export function countPendingTodos(raw: string): number {
  return parsePlanFrontmatter(raw).todos.filter(isOpenPlanTodo).length;
}

/** Id of the first pending or in_progress to-do in frontmatter order (dogfood-poc skipped), or null. */
export function nextOpenTodoId(raw: string): string | null {
  return parsePlanFrontmatter(raw).todos.find(isOpenPlanTodo)?.id ?? null;
}

/** Active plan = first *.plan.md at plansDir maxdepth 1 (sorted by name). */
export async function findActivePlanFile(plansDir: string): Promise<string | null> {
  if (!(await fileExists(plansDir))) return null;
  const files = (await readdir(plansDir)).filter((f) => f.endsWith(".plan.md")).sort();
  return files[0] ? path.join(plansDir, files[0]) : null;
}

export async function readPlan(planPath: string): Promise<string> {
  return readFile(planPath, "utf8");
}

const QUEUE_CURSOR_RE = /^- \*\*Queue cursor:\*\*\s*(.+)$/m;
const QUEUE_STATUS_RE = /^- \*\*Queue status:\*\*\s*(.+)$/m;
const QUEUE_DONE_STATUSES = new Set(["exhausted", "completed", "done"]);

export interface RunQueueState {
  queue: string[];
  /** Index into `queue` from the cursor number or its `current:` name; null when neither fits. */
  cursor: number | null;
  /** Plan named by the cursor (`queue[cursor]`, else the raw `current:` basename). */
  current: string | null;
  status: string | null;
  finished: boolean;
  /** `Queue status: stopped`: not finished, the cursor is kept for a later resume. */
  stopped: boolean;
}

/** Read-only projection of the HANDOFF Run queue / Queue cursor / Queue status fields. */
export function readRunQueueState(handoff: string): RunQueueState {
  const queue = extractHandoffNamedPlans(handoff).runQueue;
  let cursorIndex: number | null = null;
  let cursorPlan: string | null = null;
  const cursorRaw = QUEUE_CURSOR_RE.exec(handoff)?.[1]?.trim() ?? "";
  const indexMatch = /^(\d+)\b/.exec(cursorRaw);
  if (indexMatch?.[1]) cursorIndex = Number(indexMatch[1]);
  const currentMatch = /current:\s*`?([^`()]+?)`?\s*\)/i.exec(cursorRaw);
  if (currentMatch?.[1]) {
    const base = currentMatch[1].trim().split("/").pop() ?? "";
    if (/\.plan\.md$/i.test(base)) cursorPlan = base;
  }
  const status = QUEUE_STATUS_RE.exec(handoff)?.[1]?.trim().split(/\s+/)[0]?.replace(/[`*]/g, "");
  const queueStatus = status ? status : null;
  const finished = queueStatus !== null && QUEUE_DONE_STATUSES.has(queueStatus.toLowerCase());
  const stopped = queueStatus !== null && /^stopped\b/i.test(queueStatus);
  let cursor: number | null = null;
  if (cursorIndex !== null && cursorIndex >= 0 && cursorIndex < queue.length) {
    cursor = cursorIndex;
  } else if (cursorPlan && queue.includes(cursorPlan)) {
    cursor = queue.indexOf(cursorPlan);
  }
  const current = cursor !== null ? (queue[cursor] ?? null) : cursorPlan;
  return { queue, cursor, current, status: queueStatus, finished, stopped };
}

export interface PlanStateIo {
  readFile: (file: string) => Promise<string | null>;
  findActivePlan: (plansDir: string) => Promise<string | null>;
}

function defaultPlanStateIo(): PlanStateIo {
  return {
    readFile: async (file) => {
      try {
        return await readFile(file, "utf8");
      } catch {
        return null;
      }
    },
    findActivePlan: findActivePlanFile,
  };
}

/**
 * Basename of the plan a headless run works: the unfinished run queue's cursor
 * plan, else the HANDOFF `Plan` field. A `stopped` queue keeps its cursor for
 * a later resume but does not win over the field; the cursor plan is then only
 * the fallback for an empty field (ADR 2026-12-19 worker inheritance point 5,
 * Amend 2026-12-23).
 */
export function resolvePlanName(handoff: string): string | null {
  const queue = readRunQueueState(handoff);
  const active = extractHandoffNamedPlans(handoff).active;
  const cursorPlan = queue.queue.length > 0 && !queue.finished ? queue.current : null;
  return queue.stopped ? (active ?? cursorPlan) : (cursorPlan ?? active);
}

/**
 * Active plan path from already-read HANDOFF text: {@link resolvePlanName}
 * looked up in plans/ then plans/archive/. The alphabetical pick is a fallback
 * only when HANDOFF names no plan.
 */
export async function resolveActivePlanFromHandoff(
  root: string,
  handoff: string,
  io: PlanStateIo = defaultPlanStateIo(),
): Promise<string | null> {
  const base = resolvePlanName(handoff);
  if (!base) return io.findActivePlan(path.join(root, KIT_PATHS.contract.plans));
  for (const candidate of namedPlanCandidatePaths(root, base)) {
    if ((await io.readFile(candidate)) !== null) return candidate;
  }
  return null;
}

/** Reads `.cursor/HANDOFF.md`, then {@link resolveActivePlanFromHandoff}. */
export async function resolveActivePlanPath(
  root: string,
  io: PlanStateIo = defaultPlanStateIo(),
): Promise<string | null> {
  const handoff = (await io.readFile(path.join(root, HANDOFF_REL))) ?? "";
  return resolveActivePlanFromHandoff(root, handoff, io);
}

/**
 * An unfinished, not stopped run queue whose cursor names another plan than
 * the HANDOFF `Plan` field: headless runs ({@link resolvePlanName}) follow the
 * cursor, not the field (ADR 2026-12-19 worker inheritance point 5). Text
 * only; null when they agree or either is absent.
 */
export function queueCursorWinsMessage(handoff: string): string | null {
  const queue = readRunQueueState(handoff);
  if (queue.queue.length === 0 || queue.finished || queue.stopped || !queue.current) return null;
  const active = extractHandoffNamedPlans(handoff).active;
  if (!active || active === queue.current) return null;
  return `Queue cursor names \`${queue.current}\` and the run queue is not finished, so headless runs (agent-kit run-plan, run-plan-all) resolve that plan, not the Plan field \`${active}\`. Set Queue status to stopped (keeps the cursor for a later resume) or exhausted, or move the cursor, before a headless run of \`${active}\`.`;
}

/**
 * Plans directly under `.cursor/plans/` with an `in_progress` to-do that the
 * HANDOFF names nowhere (not the Plan field, Backlog, Parked or Run queue): a
 * plan activated without writing the field, which the plan index and headless
 * runs cannot see. Reads the directory, so explicit commands only (never the
 * agent-side inventory, which stays index + HANDOFF).
 */
export async function findUnnamedInProgressPlans(
  root: string,
  handoff: string,
  io: Pick<PlanStateIo, "readFile"> & { listDir?: (dir: string) => Promise<string[]> } = {
    ...defaultPlanStateIo(),
  },
): Promise<string[]> {
  const dir = path.join(root, KIT_PATHS.contract.plans);
  const list =
    io.listDir ??
    (async (d: string) => {
      try {
        return await readdir(d);
      } catch {
        return [];
      }
    });
  const named = extractHandoffNamedPlans(handoff);
  const known = new Set(
    [named.active, ...named.backlog, ...named.parked, ...named.runQueue].filter((f): f is string =>
      Boolean(f),
    ),
  );
  const out: string[] = [];
  for (const file of (await list(dir)).filter((f) => f.endsWith(".plan.md")).sort()) {
    if (known.has(file)) continue;
    const text = await io.readFile(path.join(dir, file));
    if (!text) continue;
    if (parsePlanFrontmatter(text).todos.some((t) => t.status === "in_progress")) out.push(file);
  }
  return out;
}

/** One line per unnamed in-progress plan (see {@link findUnnamedInProgressPlans}). */
export function unnamedInProgressMessage(file: string, active: string | null): string {
  return `\`${file}\` has an in_progress to-do but HANDOFF names it nowhere (Plan field: ${active ? `\`${active}\`` : "none"}; not in Backlog, Parked or Run queue). Write it as the Plan field or list it, or the plan index and headless runs will not see it.`;
}
