import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import {
  countPendingTodos,
  findUnnamedInProgressPlans,
  nextOpenTodoId,
  queueCursorWinsMessage,
  readRunQueueState,
  resolveActivePlanPath,
  unnamedInProgressMessage,
} from "./plan-state.js";
import { TICK_PROMPT, tickPromptFor } from "./run-loop.js";

function plan(status: string): string {
  return `---\nname: P\ntodos:\n  - id: t1\n    content: t1\n    status: ${status}\n---\n`;
}

async function fixture(handoff: string | null): Promise<string> {
  const root = await makeTempDir("ak-plan-state-");
  const plans = path.join(root, ".cursor", "plans");
  await mkdir(plans, { recursive: true });
  await writeFile(path.join(plans, "aaa.plan.md"), plan("completed"), "utf8");
  await writeFile(path.join(plans, "zzz.plan.md"), plan("pending"), "utf8");
  if (handoff !== null) await writeFile(path.join(root, ".cursor", "HANDOFF.md"), handoff, "utf8");
  return root;
}

describe("resolveActivePlanPath", () => {
  it("prefers the HANDOFF-named plan over the alphabetical pick", async () => {
    const root = await fixture("- **Plan:** `zzz.plan.md`\n");
    expect(await resolveActivePlanPath(root)).toBe(
      path.join(root, ".cursor", "plans", "zzz.plan.md"),
    );
  });

  it("prefers the unfinished run queue's current plan over the Plan field", async () => {
    const root = await fixture(
      [
        "- **Plan:** `aaa.plan.md`",
        "- **Run queue:** [aaa.plan.md, zzz.plan.md]",
        "- **Queue cursor:** 1 (current: zzz.plan.md)",
        "- **Queue status:** running",
        "",
      ].join("\n"),
    );
    expect(path.basename((await resolveActivePlanPath(root)) ?? "")).toBe("zzz.plan.md");
  });

  it("a stopped queue does not win over the Plan field; its cursor is the fallback for an empty field", async () => {
    const stopped = (plan: string) =>
      [
        `- **Plan:** ${plan}`,
        "- **Run queue:** [aaa.plan.md, zzz.plan.md]",
        "- **Queue cursor:** 1 (current: zzz.plan.md; third pass)",
        '- **Queue status:** stopped (operator, chat: "stop here")',
        "",
      ].join("\n");
    const root = await fixture(stopped("`aaa.plan.md`"));
    expect(path.basename((await resolveActivePlanPath(root)) ?? "")).toBe("aaa.plan.md");
    const state = readRunQueueState(stopped("`aaa.plan.md`"));
    expect(state).toMatchObject({ cursor: 1, current: "zzz.plan.md", stopped: true });
    expect(state.finished).toBe(false);
    const unnamed = await fixture(stopped("none"));
    expect(path.basename((await resolveActivePlanPath(unnamed)) ?? "")).toBe("zzz.plan.md");
  });

  it("falls back to the alphabetical pick only when HANDOFF names no plan", async () => {
    const root = await fixture("- **Plan:** none\n");
    expect(path.basename((await resolveActivePlanPath(root)) ?? "")).toBe("aaa.plan.md");
    const bare = await fixture(null);
    expect(path.basename((await resolveActivePlanPath(bare)) ?? "")).toBe("aaa.plan.md");
  });
});

describe("countPendingTodos", () => {
  it("counts indented to-dos and ignores status text inside content", () => {
    const raw = [
      "---",
      "name: Fixture",
      "todos:",
      "  - id: a1",
      "    content: 'Doc says status: pending but this one is done'",
      "    status: completed",
      "  - id: a2",
      "    content: Contínuo follow-up",
      "    status: pending",
      "  - id: dogfood-poc",
      "    content: dogfood",
      "    status: in_progress",
      "  - id: a3",
      "    content: next",
      "    status: in_progress",
      "---",
      "",
      "# Fixture",
      "status: pending",
      "",
    ].join("\n");
    expect(countPendingTodos(raw)).toBe(2);
  });

  it("returns 0 without frontmatter", () => {
    expect(countPendingTodos("# No frontmatter\nstatus: pending\n")).toBe(0);
  });
});

describe("the tick prompt names the plan the runner resolved (ADR 2026-12-19 point 5)", () => {
  it("nextOpenTodoId: first pending or in_progress in frontmatter order, dogfood-poc skipped", () => {
    const raw =
      "---\nname: P\ntodos:\n  - id: a\n    status: completed\n  - id: dogfood-poc\n    status: pending\n  - id: b\n    status: in_progress\n  - id: c\n    status: pending\n---\n";
    expect(nextOpenTodoId(raw)).toBe("b");
    expect(nextOpenTodoId(plan("completed"))).toBeNull();
  });

  it("with an unfinished queue the prompt names the cursor plan, not the Plan field", async () => {
    const root = await fixture(
      [
        "- **Plan:** `aaa.plan.md`",
        "- **Run queue:** [aaa.plan.md, zzz.plan.md]",
        "- **Queue cursor:** 1 (current: zzz.plan.md)",
        "- **Queue status:** running",
        "",
      ].join("\n"),
    );
    const resolved = (await resolveActivePlanPath(root)) ?? "";
    const rel = path.relative(root, resolved).split(path.sep).join("/");
    const prompt = tickPromptFor(rel, "t1");
    expect(prompt).toContain(
      "Read .cursor/HANDOFF.md and the plan this runner resolved: .cursor/plans/zzz.plan.md (next to-do: t1). Work that plan even if the HANDOFF Plan field names another one.",
    );
    expect(prompt).not.toContain("the active plan in .cursor/plans/");
    expect(prompt.startsWith("/run-plan - single tick")).toBe(true);
    expect(prompt.endsWith(TICK_PROMPT.slice(TICK_PROMPT.indexOf("Mark the next to-do")))).toBe(
      true,
    );
  });
});

describe("Plan-field drift (ADR 2026-12-19 worker inheritance point 5)", () => {
  const queued = (status: string, plan = "aaa.plan.md") =>
    [
      `- **Plan:** \`${plan}\``,
      "- **Run queue:** [aaa.plan.md, zzz.plan.md]",
      "- **Queue cursor:** 1 (current: zzz.plan.md)",
      `- **Queue status:** ${status}`,
      "",
    ].join("\n");

  it("an unfinished queue whose cursor names another plan wins over the Plan field", () => {
    expect(queueCursorWinsMessage(queued("running"))).toBe(
      "Queue cursor names `zzz.plan.md` and the run queue is not finished, so headless runs (agent-kit run-plan, run-plan-all) resolve that plan, not the Plan field `aaa.plan.md`. Set Queue status to stopped (keeps the cursor for a later resume) or exhausted, or move the cursor, before a headless run of `aaa.plan.md`.",
    );
    expect(queueCursorWinsMessage(queued("exhausted"))).toBeNull();
    expect(queueCursorWinsMessage(queued("stopped (operator)"))).toBeNull();
    expect(queueCursorWinsMessage(queued("running", "zzz.plan.md"))).toBeNull();
    expect(queueCursorWinsMessage("- **Plan:** `aaa.plan.md`\n")).toBeNull();
  });

  it("lists in_progress plans HANDOFF names nowhere; named, pending-only and archived plans are skipped", async () => {
    const root = await fixture(null);
    const plans = path.join(root, ".cursor", "plans");
    await writeFile(path.join(plans, "lost.plan.md"), plan("in_progress"), "utf8");
    await writeFile(path.join(plans, "listed.plan.md"), plan("in_progress"), "utf8");
    await mkdir(path.join(plans, "archive"), { recursive: true });
    await writeFile(path.join(plans, "archive", "old.plan.md"), plan("in_progress"), "utf8");
    const handoff = "- **Plan:** `zzz.plan.md`\n- **Backlog plans:**\n  - `listed.plan.md`\n";
    expect(await findUnnamedInProgressPlans(root, handoff)).toEqual(["lost.plan.md"]);
    expect(unnamedInProgressMessage("lost.plan.md", "zzz.plan.md")).toContain(
      "`lost.plan.md` has an in_progress to-do but HANDOFF names it nowhere (Plan field: `zzz.plan.md`",
    );
    expect(await findUnnamedInProgressPlans(path.join(root, "nope"), handoff)).toEqual([]);
  });
});
