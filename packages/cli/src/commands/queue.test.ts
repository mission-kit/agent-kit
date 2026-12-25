import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import { WORKER_TODOS_RELPATH } from "../usage/worker-todos.js";
import { CLI_HELP_GROUPS } from "../welcome/help-groups.js";
import { queueCommand, renderQueueGates } from "./queue.js";

const HANDOFF = [
  "- **Queue status:** exhausted (deferred: a.plan.md -> Ask a-accept)",
  "- **Queue outcomes:**",
  "  a.plan.md: deferred-operator (gate: Ask a-accept + operator merges Colony #64 (gh pr merge 64))",
  "  b.plan.md: completed",
  "",
].join("\n");

describe("renderQueueGates", () => {
  it("json is the decideQueueEndGatesAsk decision over the HANDOFF rows", () => {
    const decision = JSON.parse(renderQueueGates(HANDOFF, "json"));
    expect(decision).toEqual({
      ask: true,
      reason: "deferred_gates",
      labels: ["Resolve gates now", "Print resolution prompt", "Later"],
      gates: [
        {
          plan: "a.plan.md",
          gate: "Ask a-accept + operator merges Colony #64 (gh pr merge 64)",
          asks: ["a-accept"],
        },
      ],
    });
  });

  it("prompt is formatQueueEndResolutionPrompt; empty when nothing is deferred", () => {
    expect(renderQueueGates(HANDOFF, "prompt", "openrouter")).toBe(
      [
        "agent-kit run-plan-all --backend openrouter",
        "",
        "Re-probe the deferred-operator rows first. Operator steps done since the last run:",
        "- a.plan.md: Ask a-accept + operator merges Colony #64 (gh pr merge 64) (open Asks: a-accept)",
        "",
      ].join("\n"),
    );
    expect(renderQueueGates("", "prompt")).toBe("");
    expect(JSON.parse(renderQueueGates("", "json"))).toMatchObject({ ask: false, gates: [] });
  });

  it("text lists the gates and the relaunch line", () => {
    const text = renderQueueGates(HANDOFF, "text");
    expect(text).toContain("Deferred operator gates (1):");
    expect(text).toContain("open Asks: a-accept");
    expect(text).toContain("agent-kit run-plan-all --note @note.md");
    expect(renderQueueGates("", "text")).toBe(
      "No deferred operator gates in HANDOFF Queue outcomes.\n",
    );
  });
});

describe("agent-kit queue gates", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it("reads HANDOFF from --cwd and prints JSON; never writes HANDOFF", async () => {
    const root = await makeTempDir("agent-kit-queue-gates-");
    await mkdir(path.join(root, ".cursor"), { recursive: true });
    await writeFile(path.join(root, ".cursor", "HANDOFF.md"), HANDOFF, "utf8");
    let out = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    });
    const gates = (
      queueCommand.subCommands as Record<
        string,
        { run: (ctx: { args: Record<string, unknown> }) => Promise<void> }
      >
    ).gates;
    expect(gates).toBeDefined();
    await gates?.run({ args: { json: true, prompt: false, backend: "claude", cwd: root } });
    expect(JSON.parse(out).gates[0].plan).toBe("a.plan.md");
  });

  it("is listed in the MISSION help group", () => {
    const mission = CLI_HELP_GROUPS.find((g) => g.id === "mission");
    expect(mission?.commands).toContain("queue");
  });
});

describe("agent-kit queue next-todo / check-return", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  const plan = (statuses: string[]) =>
    `---\ntodos:\n${statuses.map((s, i) => `  - id: t${i + 1}\n    status: ${s}\n    max_ticks: 2\n`).join("")}---\n`;

  async function run(name: string, args: Record<string, unknown>) {
    let out = "";
    const capture = (chunk: unknown) => {
      out += String(chunk);
      return true;
    };
    vi.spyOn(process.stdout, "write").mockImplementation(capture);
    vi.spyOn(process.stderr, "write").mockImplementation(capture);
    process.exitCode = undefined;
    const commands = queueCommand.subCommands as Record<
      string,
      { run: (ctx: { args: Record<string, unknown> }) => Promise<void> }
    >;
    await commands[name]?.run({ args: { plan: "p.plan.md", json: false, ...args } });
    return { out, exitCode: process.exitCode ?? 0 };
  }

  it("prints the next to-do, then passes one closed to-do and rejects two", async () => {
    const cwd = await makeTempDir("agent-kit-queue-todo-");
    const file = path.join(cwd, ".cursor", "plans", "p.plan.md");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, plan(["completed", "pending", "pending"]), "utf8");
    expect(await run("next-todo", { cwd })).toEqual({
      out: "Next to-do: t2 (up to 2 worker(s))\nBefore: t1:completed,t2:pending,t3:pending\n",
      exitCode: 0,
    });

    const note =
      "Worker not recorded: in Claude Code, pass --agent <agent id> for agent-kit usage.\n";
    const check = (dispatch = "1") =>
      run("check-return", {
        cwd,
        todo: "t2",
        before: "t1:completed,t2:pending,t3:pending",
        dispatch,
      });
    expect((await check()).exitCode).toBe(0);
    const limit = await check("2");
    expect(limit.exitCode).toBe(1);
    expect(limit.out).toContain("Dispatch limit reached: t2");

    await writeFile(file, plan(["completed", "completed", "pending"]), "utf8");
    expect(await check()).toEqual({
      out: `${note}Return ok: t2 completed. Next to-do: t3.\n`,
      exitCode: 0,
    });

    for (const other of ["completed", "cancelled", "blocked"]) {
      await writeFile(file, plan(["completed", "completed", other]), "utf8");
      const two = await check();
      expect(two.exitCode).toBe(1);
      expect(two.out).toContain(
        "Return rejected (changed_other_todo): dispatched t2, also changed t3",
      );
    }

    await writeFile(file, plan(["completed", "blocked", "pending"]), "utf8");
    const hold = await check();
    expect(hold.exitCode).toBe(1);
    expect(hold.out).toContain("Plan on hold (todo_blocked)");
    expect((await run("next-todo", { cwd })).out).toContain("Blocked: t2");
  });

  it("exits 1 on a missing plan or an invalid --dispatch", async () => {
    const cwd = await makeTempDir("agent-kit-queue-todo-");
    expect((await run("next-todo", { cwd })).exitCode).toBe(1);
    const bad = await run("check-return", {
      cwd,
      todo: "t1",
      before: "t1:pending",
      dispatch: "x",
    });
    expect(bad).toEqual({ out: "--dispatch must be a positive integer.\n", exitCode: 1 });
  });

  it("records the worker of a return, one or several per to-do, and only one to-do per worker", async () => {
    const cwd = await makeTempDir("agent-kit-queue-record-");
    execFileSync("git", ["init", "-q"], { cwd });
    const file = path.join(cwd, ".cursor", "plans", "p.plan.md");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, plan(["pending", "pending"]), "utf8");
    const before = "t1:pending,t2:pending";
    const check = (agent: string, dispatch: string) =>
      run("check-return", { cwd, todo: "t1", before, dispatch, agent, json: true });

    expect((await check("w1", "1")).out).toContain("Worker w1 recorded for p.plan.md t1.");
    // A rejected return used its tokens too.
    await writeFile(file, plan(["pending", "completed"]), "utf8");
    expect((await check("w2", "2")).exitCode).toBe(1);

    const record = (args: Record<string, unknown>) => run("record-worker", { cwd, ...args });
    expect((await record({ todo: "t2", agent: "w3" })).exitCode).toBe(0);
    expect((await record({ todo: "t2", agent: "w3" })).exitCode).toBe(0);
    const clash = await record({ todo: "t2", agent: "w1" });
    expect(clash.exitCode).toBe(1);
    expect(clash.out).toContain("it is recorded for p.plan.md t1");
    expect((await record({ todo: "nope", agent: "w4" })).out).toBe("No to-do nope in p.plan.md.\n");
    expect((await record({ todo: "t1", agent: "../x" })).exitCode).toBe(1);

    const lines = async () =>
      (await readFile(path.join(cwd, WORKER_TODOS_RELPATH), "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
    expect((await lines()).map((l) => [l.agent, l.plan, l.todo])).toEqual([
      ["w1", "p.plan.md", "t1"],
      ["w2", "p.plan.md", "t1"],
      ["w3", "p.plan.md", "t2"],
    ]);
    expect(Object.keys((await lines())[0])).toEqual(["at", "agent", "plan", "todo"]);
    expect((await record({ todo: "t2", agent: "w1", replace: true })).exitCode).toBe(0);
    expect((await lines()).at(-1)).toMatchObject({ agent: "w1", todo: "t2" });
    // The record never shows up as an untracked file.
    const status = execFileSync("git", ["status", "--porcelain", "-uall"], {
      cwd,
      encoding: "utf8",
    });
    expect(status).not.toContain("worker-todos");
  });

  it("worker-context prints the call limit that holds without the hook answer", async () => {
    const { out, exitCode } = await run("worker-context", {});
    expect(out).toContain("Only if there is none: stop taking new work after 44 model calls.");
    expect(exitCode).toBe(0);
  });
});
