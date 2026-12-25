/**
 * Context cap of a Claude Code worker of `/run-plan-all`
 * (ADR 2026-08-24_agent-context-usage-cap-window-pressure, Amend 2026-12-24).
 *
 * A Bash command cannot tell which worker runs it: its environment names the
 * session, which every worker shares. The PreToolUse(Bash) hook input does
 * (`agent_id`), so the worker runs `agent-kit queue worker-context` and the
 * existing hook answers next to the output. The answer is an instruction to
 * checkpoint: it never denies the command or ends a turn, and a call without
 * that command, or outside a worker, gets nothing.
 */
import path from "node:path";
import { lastWorkerContext } from "./transcript-usage.js";
import { AGENT_ID_RE } from "./worker-todos.js";

export const WORKER_CONTEXT_CAP = 150_000;
/**
 * Used when the context cannot be read. Baseline of 2026-12-24: of the workers
 * that stayed within {@link WORKER_CONTEXT_CAP}, 90% made at most 44 calls
 * (p50 22, max 85).
 */
export const WORKER_CALL_CAP = 44;

const COMMAND_RE = /\bqueue\s+worker-context\b/;

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (typeof v === "object" && v !== null ? (v as Rec) : {});
const tokens = (n: number) => n.toLocaleString("en-US");

/** The lower of the cap and half the window, when the host reports the window. */
export function workerContextCap(windowTokens: unknown): number {
  return typeof windowTokens === "number" && windowTokens > 0
    ? Math.min(WORKER_CONTEXT_CAP, Math.floor(windowTokens / 2))
    : WORKER_CONTEXT_CAP;
}

export function formatWorkerContext(context: number | null, cap: number): string {
  if (context === null) {
    return `Worker context: unknown. Stop taking new work after ${WORKER_CALL_CAP} model calls.`;
  }
  const figure = `Worker context: ${tokens(context)} tokens at the last recorded call, cap ${tokens(cap)}.`;
  return context < cap
    ? `${figure} Go on.`
    : `${figure} Checkpoint: take no new work, leave the to-do open, write its state, return outcome partial.`;
}

/** Answer for one PreToolUse(Bash) payload; null when it is not a worker asking. */
export async function workerContextAnswer(payload: unknown): Promise<string | null> {
  const p = rec(payload);
  const command = rec(p.tool_input).command;
  if (typeof command !== "string" || !COMMAND_RE.test(command)) return null;
  const agentId = p.agent_id;
  if (typeof agentId !== "string" || agentId === "") return null;
  const cap = workerContextCap(rec(p.context_window).context_window_size);
  const session = p.transcript_path;
  if (!AGENT_ID_RE.test(agentId) || typeof session !== "string" || !session.endsWith(".jsonl")) {
    return formatWorkerContext(null, cap);
  }
  const file = path.join(session.slice(0, -".jsonl".length), "subagents", `agent-${agentId}.jsonl`);
  const last = await lastWorkerContext(file, agentId).catch(() => null);
  return formatWorkerContext(last?.calls ? last.tokens : null, cap);
}
