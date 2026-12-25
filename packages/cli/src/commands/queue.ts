import path from "node:path";
import { defineCommand } from "citty";
import { namedPlanCandidatePaths, parsePlanFrontmatter } from "../plan-index/plan-index.js";
import { readHandoffText } from "../plan-loop/dispatch-driver.js";
import { buildHandoffSlice } from "../plan-loop/handoff-slice.js";
import { isOpenPlanTodo, readPlan } from "../plan-loop/plan-state.js";
import {
  formatQueueLeaseRefusal,
  inspectQueueLease,
  QUEUE_LEASE_RELPATH,
  type QueueLeaseVerdict,
} from "../plan-loop/queue-lease.js";
import { landQueueMeta, QUEUE_META_DEFAULT_PATHS } from "../plan-loop/queue-meta-land.js";
import {
  decideQueueEndGatesAsk,
  formatQueueEndResolutionPrompt,
  type QueueEndGatesDecision,
  readDeferredGatesFromHandoff,
} from "../plan-loop/run-plan-all-orchestrator.js";
import {
  checkTodoReturn,
  formatTodoSnapshot,
  isBlockedPlanTodo,
  parseTodoSnapshot,
  type TodoReturnInput,
  todoDispatchLimit,
} from "../plan-loop/todo-return-check.js";
import { WORKER_CALL_CAP } from "../usage/worker-context.js";
import { recordWorkerTodo } from "../usage/worker-todos.js";

export type QueueGatesFormat = "text" | "json" | "prompt";

/**
 * Deferred operator gates of the last `/run-plan-all` queue, read from the
 * HANDOFF `Queue outcomes` rows with zero inference (ADR 2026-10-26 driver
 * chat, point 3). Read-only: never answers a gate, never edits HANDOFF.
 */
export function renderQueueGates(
  handoff: string,
  format: QueueGatesFormat,
  backend = "claude",
): string {
  const decision: QueueEndGatesDecision = decideQueueEndGatesAsk(
    readDeferredGatesFromHandoff(handoff),
  );
  if (format === "json") return `${JSON.stringify(decision, null, 2)}\n`;
  if (format === "prompt") {
    return decision.ask ? formatQueueEndResolutionPrompt(decision.gates, backend) : "";
  }
  if (!decision.ask) return "No deferred operator gates in HANDOFF Queue outcomes.\n";
  const lines = [`Deferred operator gates (${decision.gates.length}):`];
  for (const g of decision.gates) {
    lines.push(`- ${g.plan}: ${g.gate}`);
    if (g.asks.length) lines.push(`  open Asks: ${g.asks.join(", ")}`);
  }
  lines.push(
    "",
    "Relaunch with the resolution prompt: agent-kit queue gates --prompt > note.md && agent-kit run-plan-all --note @note.md",
  );
  return `${lines.join("\n")}\n`;
}

const gatesCommand = defineCommand({
  meta: {
    name: "gates",
    description:
      "Print the deferred operator gates from HANDOFF Queue outcomes (zero inference); --prompt prints the relaunch command and resolution prompt",
  },
  args: {
    json: { type: "boolean", description: "Print the gates decision as JSON", default: false },
    prompt: {
      type: "boolean",
      description:
        "Print the relaunch command and resolution prompt (input for `run-plan-all --note @file`); empty when no gate is deferred",
      default: false,
    },
    backend: {
      type: "string",
      description: "Backend named in the --prompt command line (default: claude)",
      default: "claude",
    },
    cwd: { type: "string", description: "Workspace folder (default: current directory)" },
  },
  async run({ args }) {
    if (args.json && args.prompt) {
      process.stderr.write("Use either --json or --prompt, not both.\n");
      process.exitCode = 1;
      return;
    }
    const root = path.resolve(typeof args.cwd === "string" && args.cwd ? args.cwd : ".");
    const handoff = (await readHandoffText(root)) ?? "";
    const format: QueueGatesFormat = args.json ? "json" : args.prompt ? "prompt" : "text";
    process.stdout.write(renderQueueGates(handoff, format, String(args.backend || "claude")));
  },
});

/**
 * Read-only queue owner lease check (ADR 2026-07-26 Amend 2026-11-16): exit 0
 * when the queue is free, stale or held by the caller's own session
 * (`AGENT_KIT_QUEUE_LEASE_SESSION`), exit 1 when another live owner holds it.
 * An orchestrator runs it before writing Queue fields; an interactive
 * /run-plan-all runs it before dispatching. Never writes the lease.
 */
export function renderQueueLease(
  verdict: QueueLeaseVerdict,
  json: boolean,
): { text: string; exitCode: number } {
  const exitCode = verdict.kind === "held" ? 1 : 0;
  if (json) return { text: `${JSON.stringify(verdict, null, 2)}\n`, exitCode };
  switch (verdict.kind) {
    case "free":
      return { text: `Queue lease: free (no ${QUEUE_LEASE_RELPATH}).\n`, exitCode };
    case "own":
      return { text: `Queue lease: held by this session (${verdict.lease.session}).\n`, exitCode };
    case "stale":
      return {
        text: `Queue lease: stale (${verdict.reason}); the next run-plan-all takes it over and logs it in HANDOFF.\n`,
        exitCode,
      };
    case "held":
      return { text: `${formatQueueLeaseRefusal(verdict)}\n`, exitCode };
  }
}

const leaseCommand = defineCommand({
  meta: {
    name: "lease",
    description:
      "Check the /run-plan-all queue owner lease (read-only): exit 0 free, stale or own session; exit 1 held by another live owner",
  },
  args: {
    json: { type: "boolean", description: "Print the lease verdict as JSON", default: false },
    cwd: { type: "string", description: "Workspace folder (default: current directory)" },
  },
  run({ args }) {
    const root = path.resolve(typeof args.cwd === "string" && args.cwd ? args.cwd : ".");
    const out = renderQueueLease(inspectQueueLease(root), Boolean(args.json));
    process.stdout.write(out.text);
    process.exitCode = out.exitCode;
  },
});

const landMetaCommand = defineCommand({
  meta: {
    name: "land-meta",
    description:
      "Commit run-plan-all queue meta (versioned HANDOFF: queue write, stop record) from a temporary worktree on origin/<base>, push queue-meta/<stamp> and open a PR/MR; the root checkout is never switched. Exit 0 landed or nothing to land, 1 refused or failed",
  },
  args: {
    cwd: { type: "string", description: "Workspace folder (default: current directory)" },
    base: { type: "string", description: "Base branch (default: staging)", default: "staging" },
    paths: {
      type: "string",
      description: `Comma-separated repository-relative files (default: ${QUEUE_META_DEFAULT_PATHS.join(",")})`,
      default: "",
    },
    message: { type: "string", description: "Commit subject (Conventional Commits)", default: "" },
  },
  async run({ args }) {
    const root = path.resolve(typeof args.cwd === "string" && args.cwd ? args.cwd : ".");
    // Same live-writer check as every plan or HANDOFF write.
    const verdict = inspectQueueLease(root);
    if (verdict.kind === "held") {
      process.stdout.write(`${formatQueueLeaseRefusal(verdict)}\n`);
      process.exitCode = 1;
      return;
    }
    const paths = String(args.paths ?? "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    const result = await landQueueMeta({
      root,
      base: String(args.base || "staging"),
      ...(paths.length ? { paths } : {}),
      ...(args.message ? { subject: String(args.message) } : {}),
      log: (line) => process.stdout.write(`${line}\n`),
    });
    if (result.status === "landed") {
      process.stdout.write(
        `Landed ${result.landed.join(", ")} on ${result.branch ?? "(no branch)"}${result.url ? ` (${result.url})` : ""}\n`,
      );
    } else if (result.status === "nothing") {
      process.stdout.write("Nothing to land.\n");
    }
    process.exitCode = result.status === "failed" ? 1 : 0;
  },
});

const rootOf = (cwd: unknown) => path.resolve(typeof cwd === "string" && cwd ? cwd : ".");

/** Exit 1: the plan is not there, or it has no to-dos to check. */
async function readPlanTodos(cwd: unknown, plan: string) {
  const root = rootOf(cwd);
  for (const file of namedPlanCandidatePaths(root, plan)) {
    const raw = await readPlan(file).catch(() => null);
    if (raw === null) continue;
    const { todos } = parsePlanFrontmatter(raw);
    if (todos.length > 0) return todos;
  }
  process.stderr.write(`No plan with to-dos named ${plan} under ${root}.\n`);
  process.exitCode = 1;
  return null;
}

const nextTodoCommand = defineCommand({
  meta: {
    name: "next-todo",
    description:
      "Print the to-do the next /run-plan-all worker gets, its dispatch limit (max_ticks, default 2) and the status snapshot to pass to check-return --before (read-only)",
  },
  args: {
    plan: { type: "string", description: "Plan basename", required: true },
    json: { type: "boolean", description: "Print as JSON", default: false },
    cwd: { type: "string", description: "Workspace folder (default: current directory)" },
  },
  async run({ args }) {
    const todos = await readPlanTodos(args.cwd, String(args.plan));
    if (!todos) return;
    const next = todos.find(isOpenPlanTodo);
    const blocked = todos.filter(isBlockedPlanTodo).map((t) => t.id);
    const before = formatTodoSnapshot(todos);
    const limit = next ? todoDispatchLimit(next) : null;
    process.stdout.write(
      args.json
        ? `${JSON.stringify({ nextTodoId: next?.id ?? null, limit, blocked, before }, null, 2)}\n`
        : `Next to-do: ${next ? `${next.id} (up to ${limit} worker(s))` : "none"}\n${blocked.length ? `Blocked: ${blocked.join(", ")} (the plan is not completed)\n` : ""}Before: ${before}\n`,
    );
  },
});

/**
 * Run by the worker, not printed by next-todo: the orchestrator would carry
 * every slice of the queue in its own context.
 */
const workerHandoffCommand = defineCommand({
  meta: {
    name: "worker-handoff",
    description:
      "For a /run-plan-all worker: the part of HANDOFF its plan needs (state fields, and the rows and entries that name the plan), with line numbers, instead of the whole file (read-only)",
  },
  args: {
    plan: { type: "string", description: "Plan basename", required: true },
    todo: { type: "string", description: "To-do id: older entries that name it are kept too" },
    cwd: { type: "string", description: "Workspace folder (default: current directory)" },
  },
  async run({ args }) {
    const handoff = await readHandoffText(rootOf(args.cwd));
    if (handoff === null) {
      process.stderr.write(`No HANDOFF to read under ${rootOf(args.cwd)}.\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(
      buildHandoffSlice(handoff, {
        plan: path.basename(String(args.plan)),
        ...(args.todo ? { todoId: String(args.todo) } : {}),
      }),
    );
  },
});

/**
 * Return check of one /run-plan-all worker (ADR 2026-07-26 pure orchestration,
 * Amend 2026-12-24): exit 0 when the queue may go on, exit 1 when it stops for
 * an Ask (return rejected, to-do cancelled or blocked, or dispatch limit).
 */
export function renderTodoReturn(
  input: TodoReturnInput,
  json: boolean,
): { text: string; exitCode: number } {
  const verdict = checkTodoReturn(input);
  const exitCode = ["reject", "hold", "limit_reached"].includes(verdict.action) ? 1 : 0;
  if (json) return { text: `${JSON.stringify(verdict, null, 2)}\n`, exitCode };
  switch (verdict.action) {
    case "next_todo":
      return {
        text: `Return ok: ${input.todoId} completed. Next to-do: ${verdict.nextTodoId}.\n`,
        exitCode,
      };
    case "retry_todo":
      return {
        text: `Return ok: ${input.todoId} is still open (worker ${input.dispatch} of ${verdict.limit}). Dispatch a clean worker for it.\n`,
        exitCode,
      };
    case "plan_completed":
      return { text: `Return ok: ${input.todoId} completed. The plan is completed.\n`, exitCode };
    case "hold":
      return {
        text: `Plan on hold (${verdict.reason}): not completed and no ship. An operator gate defers a blocked to-do; otherwise Ask novel-failure.\n`,
        exitCode,
      };
    case "limit_reached":
      return {
        text: `Dispatch limit reached: ${input.todoId} is still open after ${input.dispatch} of ${verdict.limit} worker(s). Ask novel-failure.\n`,
        exitCode,
      };
    case "reject":
      return {
        text: `Return rejected (${verdict.reason}): dispatched ${input.todoId}${verdict.others.length ? `, also changed ${verdict.others.join(", ")}` : ""}. Ask malformed-summary.\n`,
        exitCode,
      };
  }
}

/**
 * Link a Claude Code worker to its plan and to-do for `agent-kit usage`. The
 * outcome goes to stderr, so `check-return --json` stays one JSON document.
 */
async function recordWorker(opts: {
  cwd: unknown;
  plan: string;
  todo: string;
  agent: string;
  replace?: boolean;
}): Promise<boolean> {
  const { agent, todo } = opts;
  // Basename, as the plan lookup takes it: no path reaches the record.
  const plan = path.basename(opts.plan);
  const result = await recordWorkerTodo({ ...opts, root: rootOf(opts.cwd), plan });
  const say = (line: string) => process.stderr.write(`${line}\n`);
  switch (result.status) {
    case "recorded":
    case "already":
      say(`Worker ${agent} recorded for ${plan} ${todo}.`);
      return true;
    case "conflict":
      say(
        `Worker ${agent} not recorded: it is recorded for ${result.existing.plan} ${result.existing.todo}. To correct that: agent-kit queue record-worker --replace.`,
      );
      return false;
    case "failed":
      say(`Worker not recorded: ${result.reason}.`);
      return false;
  }
}

const recordWorkerCommand = defineCommand({
  meta: {
    name: "record-worker",
    description:
      "Record which plan and to-do a Claude Code worker (agent id) was dispatched for, so agent-kit usage can report tokens per to-do; for a worker that check-return --agent did not record",
  },
  args: {
    plan: { type: "string", description: "Plan basename", required: true },
    todo: { type: "string", description: "To-do id the worker was dispatched for", required: true },
    agent: { type: "string", description: "Agent id the Task tool returned", required: true },
    replace: {
      type: "boolean",
      description: "Correct a worker recorded for another to-do",
      default: false,
    },
    cwd: { type: "string", description: "Workspace folder (default: current directory)" },
  },
  async run({ args }) {
    const plan = String(args.plan);
    const todo = String(args.todo);
    const todos = await readPlanTodos(args.cwd, plan);
    if (!todos) return;
    if (!todos.some((t) => t.id === todo)) {
      process.stderr.write(`No to-do ${todo} in ${plan}.\n`);
      process.exitCode = 1;
      return;
    }
    const ok = await recordWorker({
      cwd: args.cwd,
      plan,
      todo,
      agent: String(args.agent),
      replace: Boolean(args.replace),
    });
    if (!ok) process.exitCode = 1;
  },
});

/**
 * Typed by a `/run-plan-all` worker. The figure comes from the PreToolUse(Bash)
 * hook, the only place that knows which worker is asking; this prints what
 * holds when the hook did not answer.
 */
const workerContextCommand = defineCommand({
  meta: {
    name: "worker-context",
    description:
      "For a Claude Code /run-plan-all worker: its own context against the cap (150,000 tokens, or half the window when lower), answered by the kit's Bash hook next to the output; without that answer, a limit in model calls",
  },
  run() {
    process.stdout.write(
      `The kit's Bash hook answers this in a line of its own, "Worker context: ...". Only if there is none: stop taking new work after ${WORKER_CALL_CAP} model calls.\n`,
    );
  },
});

const checkReturnCommand = defineCommand({
  meta: {
    name: "check-return",
    description:
      "Check the plan file after a /run-plan-all worker returns (the plan is only read; --agent records the worker for agent-kit usage): exit 0 go on, exit 1 when the worker changed another to-do, or its own ended cancelled, blocked or open at its limit",
  },
  args: {
    plan: { type: "string", description: "Plan basename", required: true },
    todo: { type: "string", description: "To-do id the worker was dispatched for", required: true },
    before: {
      type: "string",
      description: "The `Before:` value next-todo printed before the dispatch (id:status,...)",
      required: true,
    },
    dispatch: {
      type: "string",
      description: "Workers dispatched for this to-do so far, this one included",
      required: true,
    },
    agent: {
      type: "string",
      description: "Agent id the Task tool returned (Claude Code), recorded for agent-kit usage",
    },
    json: { type: "boolean", description: "Print the verdict as JSON", default: false },
    cwd: { type: "string", description: "Workspace folder (default: current directory)" },
  },
  async run({ args }) {
    const dispatch = Number(args.dispatch);
    if (!Number.isInteger(dispatch) || dispatch < 1) {
      process.stderr.write("--dispatch must be a positive integer.\n");
      process.exitCode = 1;
      return;
    }
    const after = await readPlanTodos(args.cwd, String(args.plan));
    if (!after) return;
    const before = parseTodoSnapshot(String(args.before));
    if (!before) {
      process.stderr.write("--before must be the `Before:` value printed by next-todo.\n");
      process.exitCode = 1;
      return;
    }
    // Before the verdict: a rejected return used its tokens too.
    if (args.agent) {
      await recordWorker({
        cwd: args.cwd,
        plan: String(args.plan),
        todo: String(args.todo),
        agent: String(args.agent),
      });
    } else {
      process.stderr.write(
        "Worker not recorded: in Claude Code, pass --agent <agent id> for agent-kit usage.\n",
      );
    }
    const out = renderTodoReturn(
      { todoId: String(args.todo), before, after, dispatch },
      Boolean(args.json),
    );
    process.stdout.write(out.text);
    process.exitCode = out.exitCode;
  },
});

export const queueCommand = defineCommand({
  meta: {
    name: "queue",
    description:
      "Read the /run-plan-all queue (`gates`: deferred operator gates from HANDOFF; `lease`: the queue owner lease; `next-todo` and `check-return`: one worker per to-do; `record-worker`: link a worker to its to-do for `agent-kit usage`; `worker-context`: a worker's own context against its cap; `worker-handoff`: the part of HANDOFF a worker needs; `land-meta`: commit versioned queue meta from a temporary worktree)",
  },
  subCommands: {
    gates: gatesCommand,
    lease: leaseCommand,
    "next-todo": nextTodoCommand,
    "check-return": checkReturnCommand,
    "record-worker": recordWorkerCommand,
    "worker-context": workerContextCommand,
    "worker-handoff": workerHandoffCommand,
    "land-meta": landMetaCommand,
  },
});
