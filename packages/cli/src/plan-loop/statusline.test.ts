import { describe, expect, it } from "vitest";
import {
  deriveStatuslineView,
  formatStatusline,
  STATUSLINE_STATE_COLORS,
  type StatuslineInput,
  statuslineRootFromStdin,
} from "./statusline.js";

function plan(statuses: string[]): string {
  const todos = statuses
    .map((s, i) => `  - id: t${i}\n    content: "x"\n    status: ${s}`)
    .join("\n");
  return `---\nname: P\ntodos:\n${todos}\nisProject: true\n---\n\n# P\n`;
}

const PLANS: Record<string, string> = {
  "alpha.plan.md": plan(["completed", "in_progress", "pending"]),
  "beta.plan.md": plan(["completed", "pending"]),
  "gamma.plan.md": plan(["completed", "cancelled"]),
};

function input(handoff: string, over: Partial<StatuslineInput> = {}): StatuslineInput {
  return {
    handoff,
    readPlan: (file) => PLANS[file] ?? null,
    lease: "free",
    pendingGates: 0,
    ...over,
  };
}

const QUEUE = (status: string) =>
  [
    "- **Plan:** `gamma.plan.md`",
    "- **Run queue:** `alpha.plan.md`, `beta.plan.md`",
    "- **Queue cursor:** 1",
    `- **Queue status:** ${status} (operator)`,
  ].join("\n");

describe("deriveStatuslineView: one test per state", () => {
  it("running: the queue status word, plan from the cursor, to-do count from its frontmatter", () => {
    expect(deriveStatuslineView(input(QUEUE("running"), { lease: "held" }))).toEqual({
      plan: "beta",
      done: 1,
      total: 2,
      state: "running",
    });
  });

  it("gate: a pending gate-exit ticket wins over the queue status", () => {
    expect(deriveStatuslineView(input(QUEUE("running"), { pendingGates: 1 }))?.state).toBe("gate");
  });

  it("held: held and paused queues", () => {
    expect(deriveStatuslineView(input(QUEUE("held")))?.state).toBe("held");
    expect(deriveStatuslineView(input(QUEUE("paused")))?.state).toBe("held");
  });

  it("blocked: an orphaned lease agent, or a blocked queue word", () => {
    expect(deriveStatuslineView(input(QUEUE("running"), { lease: "orphan" }))?.state).toBe(
      "blocked",
    );
    expect(deriveStatuslineView(input(QUEUE("blocked")))?.state).toBe("blocked");
  });

  it("done: a finished queue falls back to the Plan field; all to-dos closed is done", () => {
    expect(deriveStatuslineView(input(QUEUE("exhausted")))).toEqual({
      plan: "gamma",
      done: 2,
      total: 2,
      state: "done",
    });
  });

  it("stopped: a running queue with a stale lease has no live runner; a stopped queue word", () => {
    expect(deriveStatuslineView(input(QUEUE("running"), { lease: "stale" }))?.state).toBe(
      "stopped",
    );
    const onCursor = QUEUE("stopped").replace("gamma", "beta");
    expect(deriveStatuslineView(input(onCursor))?.state).toBe("stopped");
  });

  it("a stopped queue: the Plan field's plan, and its to-dos decide the state", () => {
    const other = QUEUE("stopped").replace("gamma", "alpha");
    expect(deriveStatuslineView(input(other))).toEqual({
      plan: "alpha",
      done: 1,
      total: 3,
      state: "running",
    });
  });

  it("no queue: in_progress to-do is running, open to-dos without one are stopped", () => {
    expect(deriveStatuslineView(input("- **Plan:** `alpha.plan.md`"))?.state).toBe("running");
    expect(deriveStatuslineView(input("- **Plan:** `beta.plan.md`"))?.state).toBe("stopped");
  });

  it("falls back to the session name, and to nothing", () => {
    expect(deriveStatuslineView(input("", { sessionName: "my session" }))).toEqual({
      plan: "my session",
      done: null,
      total: null,
      state: "stopped",
    });
    expect(deriveStatuslineView(input(""))).toBeNull();
  });

  it("a missing plan file keeps the name and drops the count", () => {
    expect(deriveStatuslineView(input("- **Plan:** `missing.plan.md`"))).toEqual({
      plan: "missing",
      done: null,
      total: null,
      state: "stopped",
    });
  });
});

describe("deriveStatuslineView: session_name names the plan (launch outside the queue)", () => {
  it("a session named after a readable plan wins over the queue cursor; its to-dos decide the state", () => {
    expect(
      deriveStatuslineView(input(QUEUE("running"), { lease: "held", sessionName: "alpha" })),
    ).toEqual({ plan: "alpha", done: 1, total: 3, state: "running" });
    expect(deriveStatuslineView(input(QUEUE("held"), { sessionName: "gamma" }))).toEqual({
      plan: "gamma",
      done: 2,
      total: 2,
      state: "done",
    });
  });

  it("the queue's orphaned lease does not mark another plan blocked; a gate ticket still shows", () => {
    expect(
      deriveStatuslineView(input(QUEUE("running"), { lease: "orphan", sessionName: "alpha" }))
        ?.state,
    ).toBe("running");
    expect(
      deriveStatuslineView(input(QUEUE("running"), { pendingGates: 1, sessionName: "alpha" }))
        ?.state,
    ).toBe("gate");
  });

  it("a session named after the cursor plan keeps the queue state", () => {
    expect(deriveStatuslineView(input(QUEUE("held"), { sessionName: "beta" }))).toEqual({
      plan: "beta",
      done: 1,
      total: 2,
      state: "held",
    });
  });

  it("queue labels, free text and unknown stems fall through to the queue cursor", () => {
    for (const sessionName of ["run-plan-all-agent-kit-dev", "my session", "nope", "../alpha"]) {
      expect(deriveStatuslineView(input(QUEUE("running"), { sessionName }))?.plan).toBe("beta");
    }
  });

  it("overrides the HANDOFF Plan field with no queue", () => {
    expect(
      deriveStatuslineView(input("- **Plan:** `beta.plan.md`", { sessionName: "alpha" }))?.plan,
    ).toBe("alpha");
  });
});

describe("formatStatusline", () => {
  it("colors only the state, one SGR code per state", () => {
    const line = formatStatusline({ plan: "beta", done: 1, total: 2, state: "running" }, true);
    expect(line).toBe("beta · 1/2 · \x1b[32mrunning\x1b[0m");
    expect(STATUSLINE_STATE_COLORS).toEqual({
      running: "32",
      gate: "33",
      held: "33",
      blocked: "31",
      done: "34",
      stopped: "2",
    });
  });

  it("plain without color and without a count", () => {
    expect(formatStatusline({ plan: "x", done: null, total: null, state: "gate" }, false)).toBe(
      "x · gate",
    );
  });
});

describe("statuslineRootFromStdin", () => {
  it("prefers workspace.project_dir, then current_dir, then cwd", () => {
    expect(
      statuslineRootFromStdin(
        JSON.stringify({
          cwd: "/c",
          workspace: { current_dir: "/w", project_dir: "/p" },
          session_name: "s",
        }),
      ),
    ).toEqual({ root: "/p", sessionName: "s" });
    expect(statuslineRootFromStdin(JSON.stringify({ cwd: "/c" }))).toEqual({
      root: "/c",
      sessionName: null,
    });
  });

  it("tolerates junk", () => {
    expect(statuslineRootFromStdin("not json")).toEqual({ root: null, sessionName: null });
    expect(statuslineRootFromStdin("")).toEqual({ root: null, sessionName: null });
  });
});
