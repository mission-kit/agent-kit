import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseHandoffMarkdown } from "../../../../dashboard/lib/semantic-model.mjs";
import {
  backlogAppearedSinceConfirm,
  CONTEXT_CHECKPOINT_ASK_LABELS,
  canDispatchQueuedPlan,
  classifyOrchestratorAction,
  decideBlockedPlanDisposition,
  decideContextCheckpointAsk,
  decideCursorAdvance,
  decideQueueDriftAsk,
  decideQueueEndGatesAsk,
  formatQueueEndResolutionPrompt,
  isForbiddenOrchestratorAction,
  isQueueConfirmGranted,
  isValidPlanWorkerSummary,
  NOVEL_FAILURE_ASK_LABELS,
  parsePlanWorkerSummary,
  QUEUE_DRIFT_ASK_LABELS,
  QUEUE_END_GATES_ASK_LABELS,
  readDeferredGatesFromHandoff,
  serializeRunPlanAllQueueFields,
} from "./run-plan-all-orchestrator.js";
import { decidePromoteCheckMissing } from "./run-plan-all-ship-lane.js";

const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

describe("confirm Ask blocks execute-queue", () => {
  it("refuses dispatch until confirmGranted", () => {
    expect(isQueueConfirmGranted({ confirmGranted: false })).toBe(false);
    expect(canDispatchQueuedPlan({ confirmGranted: false })).toBe(false);
  });

  it("allows dispatch only after confirm Ask is granted", () => {
    expect(isQueueConfirmGranted({ confirmGranted: true })).toBe(true);
    expect(canDispatchQueuedPlan({ confirmGranted: true })).toBe(true);
  });
});

describe("malformed Task summary does not advance cursor", () => {
  const queue = ["a.plan.md", "b.plan.md", "c.plan.md"];

  it("accepts a valid structured summary and advances", () => {
    const decision = decideCursorAdvance({
      queue,
      cursor: 0,
      planExhausted: true,
      summary: {
        outcome: "completed",
        lastTodoId: "validate",
        filesTouched: ["packages/cli/src/x.ts"],
      },
    });
    expect(decision.advance).toBe(true);
    expect(decision.nextCursor).toBe(1);
    expect(decision.outcome).toBe("completed");
    expect(decision.reason).toBe("valid_summary");
  });

  it("parses JSON text summaries", () => {
    const parsed = parsePlanWorkerSummary(
      'Worker done.\n```json\n{"outcome":"partial","lastTodoId":"t1","filesTouched":[]}\n```',
    );
    expect(parsed).toEqual({
      outcome: "partial",
      lastTodoId: "t1",
      filesTouched: [],
    });
    expect(isValidPlanWorkerSummary(parsed)).toBe(true);
  });

  it("rejects missing summary without inventing an outcome", () => {
    const decision = decideCursorAdvance({ queue, cursor: 1, planExhausted: true, summary: null });
    expect(decision.advance).toBe(false);
    expect(decision.reason).toBe("malformed_summary_requires_ask");
    expect(decision.outcome).toBeUndefined();
    expect(decision.nextCursor).toBeUndefined();
  });

  it("rejects invalid outcome / missing lastTodoId / non-array filesTouched", () => {
    expect(parsePlanWorkerSummary({ outcome: "done", lastTodoId: "x", filesTouched: [] })).toBe(
      null,
    );
    expect(parsePlanWorkerSummary({ outcome: "completed", lastTodoId: "", filesTouched: [] })).toBe(
      null,
    );
    expect(
      parsePlanWorkerSummary({
        outcome: "blocked",
        lastTodoId: "x",
        filesTouched: "oops",
      }),
    ).toBe(null);
    expect(isValidPlanWorkerSummary({ outcome: "completed" })).toBe(false);

    const decision = decideCursorAdvance({
      queue,
      cursor: 0,
      planExhausted: true,
      summary: { outcome: "completed", lastTodoId: "x" },
    });
    expect(decision.advance).toBe(false);
    expect(decision.reason).toBe("malformed_summary_requires_ask");
  });

  it("advances on malformed only when userAuthorizedAdvanceOnMalformed", () => {
    const blocked = decideCursorAdvance({
      queue,
      cursor: 0,
      planExhausted: false,
      summary: "not json",
    });
    expect(blocked.advance).toBe(false);

    const authorized = decideCursorAdvance({
      queue,
      cursor: 0,
      planExhausted: false,
      summary: "not json",
      userAuthorizedAdvanceOnMalformed: true,
    });
    expect(authorized.advance).toBe(true);
    expect(authorized.nextCursor).toBe(1);
    expect(authorized.outcome).toBeUndefined();
    expect(authorized.reason).toBe("user_authorized_malformed");
  });

  it("keeps the cursor while the plan has open to-dos, whatever the worker claims", () => {
    for (const outcome of ["partial", "completed"]) {
      const decision = decideCursorAdvance({
        queue,
        cursor: 0,
        planExhausted: false,
        summary: { outcome, lastTodoId: "t1", filesTouched: [] },
      });
      expect(decision).toEqual({ advance: false, reason: "plan_not_completed", outcome });
    }
  });
});

/** Plan of to-dos t1..tn; `done` are completed, the rest pending. */
function planTodos(count: number, done: string[], maxTicks?: number) {
  return Array.from({ length: count }, (_, i) => `t${i + 1}`).map((id) => ({
    id,
    status: done.includes(id) ? "completed" : "pending",
    ...(maxTicks ? { maxTicks } : {}),
  }));
}

/** Worker for t1 returned with t1 still open. */
const openReturn = {
  todoId: "t1",
  before: planTodos(3, []),
  after: planTodos(3, []),
  dispatch: 1,
};
/** Worker for the last to-do returned with it closed. */
const lastClosed = {
  todoId: "t2",
  before: planTodos(2, ["t1"]),
  after: planTodos(2, ["t1", "t2"]),
  dispatch: 1,
};

describe("one worker per to-do (ADR 2026-07-26 Amend 2026-12-24)", () => {
  const queue = ["a.plan.md", "b.plan.md"];
  const returned = (
    outcome: string,
    todoReturn: Parameters<typeof decideBlockedPlanDisposition>[0]["todoReturn"],
    extra: { failures?: string[]; blockerClass?: "none" | "operator_gate" | "other" } = {},
  ) =>
    decideBlockedPlanDisposition({
      queue,
      cursor: 0,
      summary: {
        outcome,
        lastTodoId: "t1",
        filesTouched: [],
        ...(extra.failures ? { failures: extra.failures } : {}),
      },
      blockerClass: extra.blockerClass ?? "none",
      ...(todoReturn ? { todoReturn } : {}),
    });
  const t1Closed = { ...openReturn, after: planTodos(3, ["t1"]) };

  it("partial with to-dos left keeps the queue running on the same plan, next to-do", () => {
    const d = returned("partial", t1Closed);
    expect(d).toMatchObject({
      action: "dispatch_todo",
      reason: "todo_completed",
      plan: "a.plan.md",
      nextTodoId: "t2",
      queueStatus: "running",
    });
    expect(d.nextCursor).toBeUndefined();
  });

  it("a completed claim with to-dos left does not advance or ship the plan", () => {
    expect(returned("completed", t1Closed)).toMatchObject({
      action: "dispatch_todo",
      nextTodoId: "t2",
    });
  });

  it("the last to-do closed advances the cursor", () => {
    for (const outcome of ["completed", "partial"]) {
      expect(returned(outcome, lastClosed)).toMatchObject({ action: "advance", nextCursor: 1 });
    }
  });

  it("a to-do that stays open is retried, then stops for the Ask at the limit", () => {
    expect(returned("partial", openReturn)).toMatchObject({
      action: "dispatch_todo",
      reason: "todo_still_open",
      nextTodoId: "t1",
    });
    const d = returned("partial", { ...openReturn, dispatch: 2 });
    expect(d).toMatchObject({ action: "stop", reason: "dispatch_limit_requires_ask" });
    expect(d.nextTodoId).toBeUndefined();
  });

  it("rejects a return that closed more than one to-do, whatever the outcome or gate", () => {
    const two = { ...openReturn, after: planTodos(3, ["t1", "t2"]) };
    const all = { ...openReturn, after: planTodos(3, ["t1", "t2", "t3"]) };
    for (const blockerClass of ["none", "operator_gate"] as const) {
      for (const [outcome, todoReturn] of [
        ["partial", two],
        ["completed", all],
        ["blocked", two],
      ] as const) {
        expect(returned(outcome, todoReturn, { blockerClass })).toMatchObject({
          action: "stop",
          reason: "todo_return_rejected",
        });
      }
    }
  });

  it("another to-do cancelled or blocked by the worker is rejected, whatever the claim", () => {
    for (const status of ["cancelled", "blocked"]) {
      const after = planTodos(3, ["t1"]).map((t) => (t.id === "t2" ? { ...t, status } : t));
      for (const outcome of ["partial", "completed", "blocked"]) {
        expect(returned(outcome, { ...openReturn, after })).toMatchObject({
          action: "stop",
          reason: "todo_return_rejected",
        });
      }
    }
  });

  it("the worker's own to-do cancelled or blocked never advances or ships the plan", () => {
    const ended = (status: string) => ({
      ...lastClosed,
      after: planTodos(2, ["t1"]).map((t) => (t.id === "t2" ? { ...t, status } : t)),
    });
    for (const status of ["cancelled", "blocked"]) {
      for (const outcome of ["partial", "completed"]) {
        const d = returned(outcome, ended(status));
        expect(d).toMatchObject({ action: "stop", reason: "todo_not_completed_requires_ask" });
        expect(d.nextCursor).toBeUndefined();
      }
    }
    const gate = { blockerClass: "operator_gate" as const, failures: ["host panel"] };
    expect(returned("blocked", ended("blocked"), gate).action).toBe("defer_advance");
    expect(returned("blocked", ended("cancelled"), gate).action).toBe("stop");
  });

  it("failures, blocked and a missing plan check still stop the queue", () => {
    expect(returned("partial", t1Closed, { failures: ["ci red"] }).reason).toBe(
      "non_operator_blocker",
    );
    expect(returned("blocked", openReturn).reason).toBe("non_operator_blocker");
    expect(returned("partial", undefined).reason).toBe("plan_check_missing");
    expect(returned("completed", undefined).reason).toBe("plan_check_missing");
  });

  it("a worker that never progresses ends: at most limit x to-dos dispatches", () => {
    let dispatches = 0;
    let dispatch = 0;
    for (;;) {
      dispatches += 1;
      dispatch += 1;
      const d = returned("partial", { ...openReturn, after: planTodos(3, [], 3), dispatch });
      if (d.action !== "dispatch_todo") break;
      expect(dispatches).toBeLessThan(10);
    }
    expect(dispatches).toBe(3);
  });
});

describe("blocked plan disposition (operator gates defer)", () => {
  const queue = ["a.plan.md", "b.plan.md", "c.plan.md"];
  const blocked = (lastTodoId: string, failures?: string[]) => ({
    outcome: "blocked",
    lastTodoId,
    filesTouched: [],
    ...(failures ? { failures } : {}),
  });

  it("operator gate defers the plan and advances with the queue still running", () => {
    const d = decideBlockedPlanDisposition({
      queue,
      cursor: 0,
      summary: blocked("phase3-sponsors"),
      todoReturn: openReturn,
      blockerClass: "operator_gate",
      gate: "GitHub Sponsors checkout",
    });
    expect(d.action).toBe("defer_advance");
    expect(d.reason).toBe("operator_gate_deferred");
    expect(d.outcome).toBe("deferred-operator (gate: GitHub Sponsors checkout)");
    expect(d.nextCursor).toBe(1);
    expect(d.queueStatus).toBe("running");
    expect(d.deferred).toEqual({ "a.plan.md": "GitHub Sponsors checkout" });
    expect(d.gates).toEqual([]);
  });

  it("partial on an operator gate defers too; gate falls back to the first failure", () => {
    const d = decideBlockedPlanDisposition({
      queue,
      cursor: 0,
      summary: { outcome: "partial", lastTodoId: "p2", filesTouched: [], failures: ["host panel"] },
      todoReturn: openReturn,
      blockerClass: "operator_gate",
    });
    expect(d.action).toBe("defer_advance");
    expect(d.outcome).toBe("deferred-operator (gate: host panel)");
  });

  it("true dependency stops the queue", () => {
    const d = decideBlockedPlanDisposition({
      queue,
      cursor: 1,
      summary: blocked("phase1"),
      todoReturn: openReturn,
      blockerClass: "dependency",
    });
    expect(d.action).toBe("stop");
    expect(d.reason).toBe("true_dependency");
    expect(d.queueStatus).toBe("blocked");
    expect(d.nextCursor).toBeUndefined();
  });

  it("non-operator blocker still stops the queue", () => {
    const d = decideBlockedPlanDisposition({
      queue,
      cursor: 1,
      summary: blocked("phase1", ["vitest red"]),
      todoReturn: openReturn,
      blockerClass: "other",
      gate: "ignored",
    });
    expect(d.action).toBe("stop");
    expect(d.reason).toBe("non_operator_blocker");
    expect(d.queueStatus).toBe("blocked");
    expect(d.deferred).toEqual({});
  });

  it("dependent of a deferred plan defers with gate = the blocking plan", () => {
    const d = decideBlockedPlanDisposition({
      queue,
      cursor: 1,
      blockerClass: "other",
      dependencyMap: { "a.plan.md": ["b.plan.md"] },
      deferred: { "a.plan.md": "GitHub Sponsors checkout" },
    });
    expect(d.action).toBe("defer_dependent");
    expect(d.reason).toBe("dependent_of_deferred_plan");
    expect(d.outcome).toBe("deferred-operator (gate: a.plan.md)");
    expect(d.nextCursor).toBe(2);
    expect(d.queueStatus).toBe("running");
  });

  it("a plan with no edge to the deferred plan is not deferred", () => {
    const d = decideBlockedPlanDisposition({
      queue,
      cursor: 1,
      summary: { outcome: "completed", lastTodoId: "close", filesTouched: [] },
      todoReturn: lastClosed,
      blockerClass: "other",
      dependencyMap: { "a.plan.md": ["c.plan.md"] },
      deferred: { "a.plan.md": "GitHub Sponsors checkout" },
    });
    expect(d.action).toBe("advance");
    expect(d.outcome).toBe("completed");
  });

  it("one release per plan: plan 1 ends in exit 5 and plan 2 does not start, now or on resume", () => {
    const held = decidePromoteCheckMissing({
      auth: "per-plan-release",
      plan: "a.plan.md",
      pr: 7,
      missing: ["scan"],
    });
    expect(held.action).toBe("stop");
    expect(held.outcome).toBe("deferred-operator (gate: promote PR #7, no report from scan)");

    // The stored status reads like any blocked queue, and the gate is an operator gate.
    for (const cursor of [0, 1]) {
      const d = decideBlockedPlanDisposition({
        queue,
        cursor,
        blockerClass: "operator_gate",
        gate: "promote PR #7",
        deferred: { "a.plan.md": "promote PR #7" },
        dependencyMap: { "a.plan.md": ["b.plan.md"] },
        storedQueueStatus: held.queueStatus,
      });
      expect(d.action).toBe("stop");
      expect(d.reason).toBe("previous_ship_not_done");
      expect(d.nextCursor).toBeUndefined();
      expect(d.queueStatus).toBe(held.queueStatus);
    }
  });

  it("resume converts a stored operator-gate blocked status into deferred", () => {
    const d = decideBlockedPlanDisposition({
      queue,
      cursor: 0,
      blockerClass: "operator_gate",
      gate: "GitHub Sponsors checkout",
      storedQueueStatus: "blocked",
    });
    expect(d.action).toBe("defer_advance");
    expect(d.reason).toBe("resume_converts_operator_gate");
    expect(d.nextCursor).toBe(1);
    expect(d.queueStatus).toBe("running");
  });

  it("resume of a stored non-operator block still stops", () => {
    const d = decideBlockedPlanDisposition({
      queue,
      cursor: 0,
      blockerClass: "other",
      storedQueueStatus: "blocked",
    });
    expect(d.action).toBe("stop");
    expect(d.reason).toBe("non_operator_blocker");
  });

  it("missing summary outside resume stops and requires the malformed-summary Ask", () => {
    const d = decideBlockedPlanDisposition({ queue, cursor: 0, blockerClass: "operator_gate" });
    expect(d.action).toBe("stop");
    expect(d.reason).toBe("malformed_summary_requires_ask");
  });

  it("queue end with deferred rows reports the gates and reads as exhausted", () => {
    const d = decideBlockedPlanDisposition({
      queue,
      cursor: 2,
      summary: blocked("phase2", ["billing"]),
      todoReturn: openReturn,
      blockerClass: "operator_gate",
      deferred: { "a.plan.md": "GitHub Sponsors checkout" },
    });
    expect(d.action).toBe("defer_advance");
    expect(d.nextCursor).toBe(3);
    expect(d.gates).toEqual(["a.plan.md: GitHub Sponsors checkout", "c.plan.md: billing"]);
    expect(d.queueStatus).toBe(
      "exhausted (deferred: a.plan.md -> GitHub Sponsors checkout; c.plan.md -> billing)",
    );
    expect(d.queueStatus.split(/\s+/)[0]).toBe("exhausted");
  });

  it("queue end with no deferred rows is plain exhausted", () => {
    const d = decideBlockedPlanDisposition({
      queue,
      cursor: 2,
      summary: { outcome: "completed", lastTodoId: "close", filesTouched: [] },
      todoReturn: lastClosed,
      blockerClass: "other",
    });
    expect(d.queueStatus).toBe("exhausted");
    expect(d.gates).toEqual([]);
  });
});

describe("HANDOFF queue fields round-trip", () => {
  it("serializes Mode / Run queue / cursor / status / outcomes for parseHandoffMarkdown", () => {
    const md = serializeRunPlanAllQueueFields({
      plan: "cockpit-run-plan-all-queue.plan.md",
      lastUpdated: "2026-07-26 13:49",
      mode: "run-plan-all",
      runQueue: [
        "checklist-plans-active-progress-shimmer.plan.md",
        "monitor-feed-single-roll-residuals.plan.md",
        "cockpit-run-plan-all-queue.plan.md",
      ],
      queueCursor: 2,
      queueCursorPlan: "cockpit-run-plan-all-queue.plan.md",
      queueStatus: "running",
      confirmedBacklog: [
        "eligible-not-queued.plan.md",
        "checklist-plans-active-progress-shimmer.plan.md",
      ],
      queueOutcomes: {
        "checklist-plans-active-progress-shimmer.plan.md": "completed",
        "monitor-feed-single-roll-residuals.plan.md": "completed",
      },
    });

    expect(md).toContain(
      "- **Confirmed backlog:** [eligible-not-queued.plan.md, checklist-plans-active-progress-shimmer.plan.md]",
    );

    const handoff = parseHandoffMarkdown(md);
    expect(handoff).not.toBeNull();
    if (!handoff) throw new Error("expected parseHandoffMarkdown to return a handoff");
    expect(handoff.mode).toBe("run-plan-all");
    expect(handoff.runQueue).toEqual([
      "checklist-plans-active-progress-shimmer.plan.md",
      "monitor-feed-single-roll-residuals.plan.md",
      "cockpit-run-plan-all-queue.plan.md",
    ]);
    expect(handoff.queueCursor).toBe(2);
    expect(handoff.queueCursorPlan).toBe("cockpit-run-plan-all-queue.plan.md");
    expect(handoff.queueStatus).toBe("running");
    expect(handoff.queueOutcomes).toEqual({
      "checklist-plans-active-progress-shimmer.plan.md": "completed",
      "monitor-feed-single-roll-residuals.plan.md": "completed",
    });
  });
});

describe("queue drift Ask (confirmed backlog set)", () => {
  it("pins Resume frozen queue / Insert new backlog / Re-synthesize", () => {
    expect([...QUEUE_DRIFT_ASK_LABELS]).toEqual([
      "Resume frozen queue",
      "Insert new backlog",
      "Re-synthesize",
    ]);
  });

  it("does not Ask when stable Backlog was already present at confirm", () => {
    const confirmed = ["a.plan.md", "b.plan.md", "outside-queue.plan.md"];
    const current = ["outside-queue.plan.md", "b.plan.md", "a.plan.md"];
    expect(backlogAppearedSinceConfirm(confirmed, current)).toEqual([]);
    const decision = decideQueueDriftAsk({
      confirmedBacklog: confirmed,
      currentBacklog: current,
    });
    expect(decision.ask).toBe(false);
    expect(decision.reason).toBe("no_drift");
    expect(decision.newBacklog).toEqual([]);
  });

  it("asks only when a Backlog plan appeared after the last queue confirm", () => {
    const decision = decideQueueDriftAsk({
      confirmedBacklog: ["a.plan.md", "outside-queue.plan.md"],
      currentBacklog: ["a.plan.md", "outside-queue.plan.md", "new-after-confirm.plan.md"],
    });
    expect(decision.ask).toBe(true);
    expect(decision.reason).toBe("backlog_appeared_since_confirm");
    expect(decision.newBacklog).toEqual(["new-after-confirm.plan.md"]);
    expect([...decision.labels]).toEqual([...QUEUE_DRIFT_ASK_LABELS]);
  });

  it("asks when a stored queue item is missing or status-invalidated", () => {
    const decision = decideQueueDriftAsk({
      confirmedBacklog: ["a.plan.md"],
      currentBacklog: ["a.plan.md"],
      queuedPlanInvalid: true,
    });
    expect(decision.ask).toBe(true);
    expect(decision.reason).toBe("queued_plan_invalid");
  });
});

describe("context checkpoint Ask (plan boundaries)", () => {
  it("pins Continue queue / Stop and prepare handoff / Change queue", () => {
    expect([...CONTEXT_CHECKPOINT_ASK_LABELS]).toEqual([
      "Continue queue",
      "Stop and prepare handoff",
      "Change queue",
    ]);
  });

  it("pins novel-failure labels (no fourth label)", () => {
    expect([...NOVEL_FAILURE_ASK_LABELS]).toEqual([
      "Retry recovery once",
      "Hold and document",
      "Stop the queue",
    ]);
  });

  it("asks only at a plan boundary when estimated window use is about 50% or more", () => {
    expect(decideContextCheckpointAsk({ atPlanBoundary: false, estimatedWindowUse: 0.9 }).ask).toBe(
      false,
    );
    expect(
      decideContextCheckpointAsk({ atPlanBoundary: true, estimatedWindowUse: 0.49 }).reason,
    ).toBe("below_threshold");
    const hit = decideContextCheckpointAsk({
      atPlanBoundary: true,
      estimatedWindowUse: 0.5,
    });
    expect(hit.ask).toBe(true);
    expect(hit.reason).toBe("checkpoint");
    expect([...hit.labels]).toEqual([...CONTEXT_CHECKPOINT_ASK_LABELS]);
  });
});

describe("queue-end gates Ask (deferred-operator rows)", () => {
  it("pins Resolve gates now / Print resolution prompt / Later", () => {
    expect([...QUEUE_END_GATES_ASK_LABELS]).toEqual([
      "Resolve gates now",
      "Print resolution prompt",
      "Later",
    ]);
  });

  it("does not Ask when the queue ends with no deferred row", () => {
    const decision = decideQueueEndGatesAsk({});
    expect(decision.ask).toBe(false);
    expect(decision.reason).toBe("no_deferred");
    expect(decision.gates).toEqual([]);
  });

  it("asks once with every gate and the Ask ids each gate names", () => {
    const decision = decideQueueEndGatesAsk({
      "kit-release.plan.md":
        "Ask kit-public-release-adr-accept + p2 operator applies the refs/tags/v* ruleset",
      "colony-shell.plan.md":
        "Asks colony-shell-interactive-home + colony-plan-crud-delete (gates t1 t2 t4)",
      "dogfood.plan.md": "operator dogfood of Colony main",
    });
    expect(decision.ask).toBe(true);
    expect(decision.reason).toBe("deferred_gates");
    expect([...decision.labels]).toEqual([...QUEUE_END_GATES_ASK_LABELS]);
    expect(decision.gates.map((g) => [g.plan, g.asks])).toEqual([
      ["kit-release.plan.md", ["kit-public-release-adr-accept"]],
      ["colony-shell.plan.md", ["colony-shell-interactive-home", "colony-plan-crud-delete"]],
      ["dogfood.plan.md", []],
    ]);
  });

  it("prints the re-run command and one line per gate", () => {
    const { gates } = decideQueueEndGatesAsk({
      "a.plan.md": "Ask a-accept",
      "b.plan.md": "operator merges Colony #60",
    });
    expect(formatQueueEndResolutionPrompt(gates, "openrouter")).toBe(
      [
        "agent-kit run-plan-all --backend openrouter",
        "",
        "Re-probe the deferred-operator rows first. Operator steps done since the last run:",
        "- a.plan.md: Ask a-accept (open Asks: a-accept)",
        "- b.plan.md: operator merges Colony #60",
        "",
      ].join("\n"),
    );
  });
});

describe("readDeferredGatesFromHandoff (agent-kit queue gates)", () => {
  // Shape of the 2026-10-26 fifth-pass rows: nested parentheses inside the gate.
  const handoff = [
    "# Handoff",
    "- **Queue status:** exhausted (deferred: a.plan.md -> x)",
    "- **Queue outcomes:**",
    "  (fifth pass, confirmed 2026-10-26: queue-confirm operator reply 1 Run as proposed)",
    "  done.plan.md: completed (to-dos: d0, d1)",
    "  colony-shell.plan.md: deferred-operator (gate: operator merges Colony #64 t2 plan CRUD (gh pr merge 64 -R mission-kit/colony --merge), runs the smoke in manual mode, t6 dogfood; agent-inferred, 2026-10-26) (worker blocked; 4/7 completed)",
    "  kit-release.plan.md: deferred-operator (gate: Ask kit-public-release-adr-accept + operator applies the ruleset (p2 checklist step 1))",
    "  dep.plan.md: deferred-operator (gate: kit-release.plan.md)",
    "- **Ship auth:** per-plan-release",
    "  stray.plan.md: deferred-operator (gate: not in Queue outcomes)",
  ].join("\n");

  it("returns basename -> gate for deferred rows only, with nested parentheses kept", () => {
    expect(readDeferredGatesFromHandoff(handoff)).toEqual({
      "colony-shell.plan.md":
        "operator merges Colony #64 t2 plan CRUD (gh pr merge 64 -R mission-kit/colony --merge), runs the smoke in manual mode, t6 dogfood; agent-inferred, 2026-10-26",
      "kit-release.plan.md":
        "Ask kit-public-release-adr-accept + operator applies the ruleset (p2 checklist step 1)",
      "dep.plan.md": "kit-release.plan.md",
    });
  });

  it("feeds decideQueueEndGatesAsk (the Ask ids a gate names)", () => {
    const decision = decideQueueEndGatesAsk(readDeferredGatesFromHandoff(handoff));
    expect(decision.ask).toBe(true);
    expect(decision.gates.find((g) => g.plan === "kit-release.plan.md")?.asks).toEqual([
      "kit-public-release-adr-accept",
    ]);
  });

  // Fails if OUTCOME_ROW_RE stops accepting the leading "- " that the writer below emits.
  it("reads the bulleted rows serializeRunPlanAllQueueFields writes", () => {
    const written = serializeRunPlanAllQueueFields({
      runQueue: ["a.plan.md", "b.plan.md"],
      queueCursor: 2,
      queueStatus: "exhausted (deferred: b.plan.md -> Ask b-accept)",
      queueOutcomes: {
        "a.plan.md": "completed",
        "b.plan.md": "deferred-operator (gate: Ask b-accept)",
      },
    });
    expect(readDeferredGatesFromHandoff(written)).toEqual({ "b.plan.md": "Ask b-accept" });
  });

  // Shape of the 2026-11-06 eleventh-pass rows: bullet, backticks, notes after the gate.
  it("reads bulleted rows with a backticked basename and notes after the gate", () => {
    expect(
      readDeferredGatesFromHandoff(
        [
          "- **Queue outcomes:** (eleventh pass)",
          "  - `done.plan.md`: completed, lastTodoId x",
          "  - `b.plan.md`: deferred-operator (gate: t0 export; g0 choice), agent-inferred, no ship",
        ].join("\n"),
      ),
    ).toEqual({ "b.plan.md": "t0 export; g0 choice" });
  });

  it("is empty without the field, without deferred rows, or with an unclosed gate group", () => {
    expect(readDeferredGatesFromHandoff("")).toEqual({});
    expect(readDeferredGatesFromHandoff("- **Queue outcomes:**\n  a.plan.md: completed\n")).toEqual(
      {},
    );
    expect(
      readDeferredGatesFromHandoff(
        "- **Queue outcomes:**\n  a.plan.md: deferred-operator (gate: merge #1 (truncated\n",
      ),
    ).toEqual({ "a.plan.md": "merge #1 (truncated" });
  });

  // run-plan-all-consolidate.sh --rewrite-queue keeps displaced rows under this bullet.
  it("ignores deferred rows kept under Queue outcomes anteriores", () => {
    expect(
      readDeferredGatesFromHandoff(
        [
          "- **Queue outcomes:**",
          "  - a.plan.md: completed",
          "- **Queue outcomes anteriores:**",
          "  old.plan.md: deferred-operator (gate: merge #1)",
        ].join("\n"),
      ),
    ).toEqual({});
  });
});

describe("in-window implement guard (transcript 606a14a5)", () => {
  it("forbids product edits, tests, CHANGELOG, plan edits, and in-window /run-plan implement", () => {
    expect(isForbiddenOrchestratorAction({ kind: "product_edit", path: "src/app.ts" })).toBe(true);
    expect(isForbiddenOrchestratorAction({ kind: "run_tests" })).toBe(true);
    expect(isForbiddenOrchestratorAction({ kind: "write_changelog", path: "CHANGELOG.md" })).toBe(
      true,
    );
    expect(
      isForbiddenOrchestratorAction({
        kind: "edit_plan_file",
        path: ".cursor/plans/foo.plan.md",
      }),
    ).toBe(true);
    expect(isForbiddenOrchestratorAction({ kind: "in_window_run_plan_implement" })).toBe(true);
    expect(classifyOrchestratorAction({ kind: "product_edit" })).toBe("forbidden");
  });

  it("allows Ask, Task dispatch, HANDOFF queue writes, approved consolidation, and the ship lane", () => {
    expect(classifyOrchestratorAction({ kind: "ask" })).toBe("allowed");
    expect(classifyOrchestratorAction({ kind: "task_dispatch" })).toBe("allowed");
    expect(classifyOrchestratorAction({ kind: "handoff_queue_write" })).toBe("allowed");
    expect(classifyOrchestratorAction({ kind: "approved_consolidation" })).toBe("allowed");
    expect(classifyOrchestratorAction({ kind: "ship_lane" })).toBe("allowed");
    expect(isForbiddenOrchestratorAction({ kind: "task_dispatch" })).toBe(false);
    expect(isForbiddenOrchestratorAction({ kind: "ship_lane" })).toBe(false);
  });
});

describe("run-plan-all.md orchestrator prose contract", () => {
  it("keeps confirm-before-execute, malformed Ask, pure orchestrator, and Task-per-to-do invariants", async () => {
    const command = await readFile(
      path.join(REPOSITORY_ROOT, ".cursor/commands/run-plan-all.md"),
      "utf8",
    );

    expect(command).toMatch(/pure orchestrator/i);
    expect(command).toMatch(/dispatches one Task subagent per to-do/i);
    expect(command).toMatch(/must not.*implement to-dos/i);
    expect(command).toMatch(/Missing or malformed summary/i);
    expect(command).toMatch(/Ask the user.*before advancing the cursor/i);
    expect(command).toMatch(/Do not invent an outcome/i);
    expect(command).toMatch(/confirm Ask/i);
    expect(command).toContain("**One Task per to-do, sequential.**");
    expect(command).toContain("agent-kit queue check-return");
    expect(command).toContain("Run plans only");
    expect(command).toContain("per-plan-release");
    expect(command).toContain("One release per completed plan");
    expect(command).toMatch(/Workers never `\/git-prod`/);
    expect(command).toContain("Continue queue");
    expect(command).toContain("Stop and prepare handoff");
    expect(command).toContain("Change queue");
    expect(command).toContain("Confirmed backlog");
    expect(command).toContain("Retry recovery once");
    expect(command).toContain("Hold and document");
    expect(command).toContain("Stop the queue");
  });
});

/** Any wording that puts a whole plan in one worker (ADR 2026-07-26, Amend 2026-12-24). */
const PER_PLAN_DISPATCH = [
  /\b(?:Tasks?|subagents?|workers?)(?:\s+(?:Tasks?|subagents?|workers?))*\s+(?:is\s+)?\**per (?:queued |approved )?plan\b/i,
  /\bper-plan\s+(?:`\/run-plan`\s+)?(?:Tasks?|subagents?|workers?)\b/i,
  /\bplan Tasks?\b/i,
  /\bone `?\/run-plan`? Task per\b(?! to-do)/i,
  /\bworker running one queued plan\b/i,
  /\bin-session loop for this plan\b/i,
  /\beach plan runs in (?:a|its own) \**Task\b/i,
];

describe("dispatch unit is the to-do, in every surface that states it", () => {
  const kit = [
    ".cursor/commands/run-plan-all.md",
    ".cursor/commands/run-plan.md",
    ".cursor/skills/core/hitl-gates/SKILL.md",
    ".cursor/skills/core/hitl-gates/pending-ticket.md",
    ".cursor/skills/core/hitl-gates/procedures.md",
    ".cursor/skills/core/hitl-gates/run-plan-all-no-task.md",
    ".cursor/skills/core/hitl-gates/run-plan-all-queue.md",
    ".cursor/skills/core/hitl-gates/run-plan-tick-contract.md",
    "autogit/plan-routine.md",
    "packages/cli/src/hooks/hard-rules.ts",
  ];
  // Some of these are not in the public mirror.
  const docs = [
    "docs/getting-started.md",
    "docs/layers-spec.md",
    "docs/capability-inventory.md",
    "docs/evidence/five-layer-claim-matrix.md",
    "docs/product-context/acp-client-architecture.md",
  ].filter((file) => existsSync(path.join(REPOSITORY_ROOT, file)));

  it("the patterns catch the wording used before the amend", () => {
    for (const old of [
      "dispatches one Task subagent per queued plan",
      "**One Task per plan, sequential.**",
      "Mandatory execution Task is **per queued plan**",
      "Dispatch one `/run-plan` Task per queued plan",
      "dispatched workers per plan",
      "with one worker Task per plan",
      "inside a `/run-plan-all` per-plan Task",
      "per-plan `/run-plan` workers",
      "before the next plan Task",
      "You are an Agent Kit worker running one queued plan for /run-plan-all.",
      "otherwise in-session loop for this plan only",
      "each plan runs in a **Task** subagent",
    ]) {
      expect(
        PER_PLAN_DISPATCH.some((re) => re.test(old)),
        old,
      ).toBe(true);
    }
  });

  for (const file of [...kit, ...docs]) {
    it(`${file} has no per-plan dispatch wording`, async () => {
      const text = await readFile(path.join(REPOSITORY_ROOT, file), "utf8");
      const hits = text
        .split("\n")
        .flatMap((line) => PER_PLAN_DISPATCH.map((re) => re.exec(line)?.[0]).filter(Boolean));
      expect(hits).toEqual([]);
    });
  }

  it("the worker template gives one to-do and forbids closing another", async () => {
    const page = await readFile(
      path.join(REPOSITORY_ROOT, ".cursor/skills/core/hitl-gates/run-plan-all-queue.md"),
      "utf8",
    );
    const template = /### Subagent prompt template[\s\S]*?```text\n([\s\S]*?)\n```/.exec(page)?.[1];
    expect(template).toContain("Execute ONLY the to-do below");
    expect(template).toMatch(/^To-do: <id>/m);
    expect(template).toContain("Never start, complete, cancel, block or reopen another one");
    expect(page).toContain("Mandatory execution Task is **per to-do**");
  });
});
