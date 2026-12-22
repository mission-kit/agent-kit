/**
 * One-line run state for a Claude Code `statusLine` command (`agent-kit
 * statusline`, ADR 2026-08-13 Amend 2026-12-20 point 2): `<plan> · <done>/<total>
 * · <state>`, the state colored by {@link STATUSLINE_STATE_COLORS}.
 *
 * Local files only (HANDOFF queue fields and Plan field, the queue lease, the
 * gate-exit marker, the plan frontmatter); no network. The live phase of a
 * headless run lives in its process memory, so the state words reuse its
 * vocabulary (`LiveRunPhase`) and are derived from these files instead.
 */
import { extractHandoffNamedPlans, parsePlanFrontmatter } from "../plan-index/plan-index.js";
import { readRunQueueState } from "./plan-state.js";
import type { QueueLeaseVerdict } from "./queue-lease.js";

export type StatuslineState = "running" | "gate" | "held" | "blocked" | "done" | "stopped";

/**
 * The one state -> color table. running green, gate/held yellow, blocked red,
 * done blue, stopped dim (SGR codes).
 */
export const STATUSLINE_STATE_COLORS: Readonly<Record<StatuslineState, string>> = {
  running: "32",
  gate: "33",
  held: "33",
  blocked: "31",
  done: "34",
  stopped: "2",
};

const DONE_TODO = new Set(["completed", "cancelled"]);
const QUEUE_HELD = new Set(["held", "paused"]);
const QUEUE_BLOCKED = new Set(["blocked", "failed"]);

export interface StatuslineInput {
  handoff: string;
  /** Plan file text for a basename (`foo.plan.md`), or null when unreadable. */
  readPlan: (file: string) => string | null;
  lease: QueueLeaseVerdict["kind"] | "orphan";
  /** Pending gate-exit tickets (`.cursor/context/gate-exit.json`). */
  pendingGates: number;
  /**
   * Claude Code `session_name` from stdin. When it is a plan stem with a
   * readable plan file (`agent-kit launch` names the session after the plan),
   * that plan wins; otherwise it is the label when HANDOFF names no plan.
   */
  sessionName?: string | null;
}

export interface StatuslineView {
  plan: string;
  done: number | null;
  total: number | null;
  state: StatuslineState;
}

function planStem(file: string): string {
  return file.replace(/\.plan\.md$/i, "");
}

/** `<stem>.plan.md` for a session name that is a plan stem, else null. */
function sessionPlanFile(sessionName: string | null | undefined): string | null {
  const stem = (sessionName ?? "").trim();
  return /^[A-Za-z0-9._-]+$/.test(stem) ? `${stem}.plan.md` : null;
}

/**
 * Which plan and which state. Plan: a session named after a readable plan
 * (an out-of-queue `/run-plan` launched by `agent-kit launch`), then the
 * queue cursor of an unfinished queue, then the HANDOFF Plan field. State
 * order: a pending gate ticket wins; an orphaned lease agent is blocked
 * (only for the queue's own plan); an unfinished queue reads its `Queue status` word
 * (a `running` queue whose lease is stale has no live runner: stopped); with
 * no queue, the plan's to-dos decide (any in_progress running, all closed
 * done, else stopped). Null when there is nothing to name.
 */
export function deriveStatuslineView(input: StatuslineInput): StatuslineView | null {
  const queue = readRunQueueState(input.handoff);
  const inQueue = queue.queue.length > 0 && !queue.finished && queue.current !== null;
  const sessionFile = sessionPlanFile(input.sessionName);
  const sessionText = sessionFile ? input.readPlan(sessionFile) : null;
  const queueFile = inQueue ? queue.current : null;
  const file =
    (sessionText !== null ? sessionFile : null) ??
    queueFile ??
    extractHandoffNamedPlans(input.handoff).active;
  // The queue's state words describe the cursor plan only.
  const ownQueue = inQueue && file === queueFile;
  const text =
    sessionText !== null && file === sessionFile ? sessionText : file ? input.readPlan(file) : null;
  const todos = text ? parsePlanFrontmatter(text).todos : [];
  const total = text ? todos.length : null;
  const done = text ? todos.filter((t) => DONE_TODO.has(t.status)).length : null;
  const name = file ? planStem(file) : (input.sessionName ?? "").trim();
  if (!name) return null;

  let state: StatuslineState;
  const word = (queue.status ?? "").toLowerCase();
  if (input.pendingGates > 0) state = "gate";
  else if (input.lease === "orphan" && (ownQueue || !inQueue)) state = "blocked";
  else if (queue.queue.length > 0 && queue.finished && !file) state = "done";
  else if (ownQueue && word) {
    if (QUEUE_HELD.has(word)) state = "held";
    else if (QUEUE_BLOCKED.has(word)) state = "blocked";
    else if (word === "running") state = input.lease === "stale" ? "stopped" : "running";
    else state = "stopped";
  } else if (todos.some((t) => t.status === "in_progress")) state = "running";
  else if (total !== null && total > 0 && done === total) state = "done";
  else state = "stopped";
  return { plan: name, done, total, state };
}

/** `<plan> · <done>/<total> · <state>`; the state in its color unless `color` is false. */
export function formatStatusline(view: StatuslineView, color: boolean): string {
  const parts = [view.plan];
  if (view.done !== null && view.total !== null) parts.push(`${view.done}/${view.total}`);
  const state = color
    ? `\x1b[${STATUSLINE_STATE_COLORS[view.state]}m${view.state}\x1b[0m`
    : view.state;
  parts.push(state);
  return parts.join(" · ");
}

/** Project root from the statusLine stdin JSON (`workspace.project_dir`, then `current_dir`, then `cwd`). */
export function statuslineRootFromStdin(raw: string): {
  root: string | null;
  sessionName: string | null;
} {
  try {
    const data = JSON.parse(raw) as {
      cwd?: unknown;
      session_name?: unknown;
      workspace?: { project_dir?: unknown; current_dir?: unknown };
    };
    const pick = [data.workspace?.project_dir, data.workspace?.current_dir, data.cwd].find(
      (v): v is string => typeof v === "string" && v.length > 0,
    );
    return {
      root: pick ?? null,
      sessionName: typeof data.session_name === "string" ? data.session_name : null,
    };
  } catch {
    return { root: null, sessionName: null };
  }
}
