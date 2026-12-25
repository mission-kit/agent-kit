/**
 * Which plan and to-do a Claude Code worker was dispatched for
 * (ADR 2026-08-14_mc-idle-session-token-cost-no-go, Amend 2026-12-24, point 5).
 *
 * `agent-kit queue check-return --agent` and `agent-kit queue record-worker`
 * write it; `agent-kit usage` reads it. One JSON line per worker, append-only:
 * no lock is needed, and a damaged line loses one worker, not the file. It holds
 * an agent id, a plan basename, a to-do id and a time: no message text, no path.
 * Local and gitignored.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { ensurePathIgnored, gitAt } from "../utils/git-local-exclude.js";
import { KIT_PATHS } from "../utils/kit-paths.js";

export const WORKER_TODOS_RELPATH = KIT_PATHS.local.workerTodos;

/** Shape of the ids Claude Code gives its agents; also safe as a file name part. */
export const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export interface WorkerTodo {
  /** ISO 8601 time of the record, not of the dispatch. */
  at: string;
  agent: string;
  /** Plan basename. */
  plan: string;
  todo: string;
}

export interface WorkerTodoRecord {
  byAgent: Map<string, WorkerTodo>;
  unreadableLines: number;
}

const text = (v: unknown): v is string => typeof v === "string" && v !== "";

function parseLine(line: string): WorkerTodo | null {
  try {
    const r = JSON.parse(line) as Partial<WorkerTodo> | null;
    if (!r || !text(r.agent) || !AGENT_ID_RE.test(r.agent) || !text(r.plan) || !text(r.todo)) {
      return null;
    }
    return { at: text(r.at) ? r.at : "", agent: r.agent, plan: r.plan, todo: r.todo };
  } catch {
    return null;
  }
}

/** The last line of an agent wins: that is how `--replace` corrects one. */
export function readWorkerTodos(root: string): WorkerTodoRecord {
  const byAgent = new Map<string, WorkerTodo>();
  let unreadableLines = 0;
  let raw = "";
  try {
    raw = readFileSync(path.join(root, WORKER_TODOS_RELPATH), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") unreadableLines++;
  }
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    const entry = parseLine(line);
    if (entry) byAgent.set(entry.agent, entry);
    else unreadableLines++;
  }
  return { byAgent, unreadableLines };
}

export type RecordWorkerResult =
  | { status: "recorded" | "already" }
  /** Recorded for another to-do: a worker has one, so nothing is written. */
  | { status: "conflict"; existing: WorkerTodo }
  | { status: "failed"; reason: string };

/** Never throws: a record that cannot be written must not stop a queue. */
export async function recordWorkerTodo(opts: {
  root: string;
  agent: string;
  plan: string;
  todo: string;
  replace?: boolean;
  now?: Date;
}): Promise<RecordWorkerResult> {
  const { root, agent, plan, todo } = opts;
  if (!AGENT_ID_RE.test(agent))
    return { status: "failed", reason: `"${agent}" is not an agent id` };
  const existing = readWorkerTodos(root).byAgent.get(agent);
  if (existing?.plan === plan && existing.todo === todo) return { status: "already" };
  if (existing && !opts.replace) return { status: "conflict", existing };
  try {
    if (!(await ensurePathIgnored(gitAt(root), root, WORKER_TODOS_RELPATH))) {
      return { status: "failed", reason: `${WORKER_TODOS_RELPATH} is not ignored by git` };
    }
    const file = path.join(root, WORKER_TODOS_RELPATH);
    mkdirSync(path.dirname(file), { recursive: true });
    const entry: WorkerTodo = { at: (opts.now ?? new Date()).toISOString(), agent, plan, todo };
    // A line cut off by a crash must not swallow this one.
    appendFileSync(file, `${needsNewline(file) ? "\n" : ""}${JSON.stringify(entry)}\n`, "utf8");
    return { status: "recorded" };
  } catch (err) {
    return { status: "failed", reason: err instanceof Error ? err.message : String(err) };
  }
}

function needsNewline(file: string): boolean {
  try {
    const raw = readFileSync(file, "utf8");
    return raw !== "" && !raw.endsWith("\n");
  } catch {
    return false;
  }
}
