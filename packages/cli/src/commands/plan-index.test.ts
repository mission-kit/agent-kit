import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import { planFieldDriftWarnings } from "./plan-index.js";
import { validateCommand } from "./validate.js";

const plan = (status: string) =>
  `---\nname: P\ntodos:\n  - id: t1\n    content: t1\n    status: ${status}\n---\n`;

async function workspace(handoff: string): Promise<string> {
  const root = await makeTempDir("ak-plan-drift-");
  const plans = path.join(root, ".cursor", "plans");
  await mkdir(plans, { recursive: true });
  await writeFile(path.join(plans, "aaa.plan.md"), plan("pending"), "utf8");
  await writeFile(path.join(plans, "zzz.plan.md"), plan("pending"), "utf8");
  await writeFile(path.join(plans, "lost.plan.md"), plan("in_progress"), "utf8");
  await writeFile(path.join(root, ".cursor", "HANDOFF.md"), handoff, "utf8");
  return root;
}

const DRIFTED = [
  "- **Plan:** `aaa.plan.md`",
  "- **Run queue:** [aaa.plan.md, zzz.plan.md]",
  "- **Queue cursor:** 1 (current: zzz.plan.md)",
  "- **Queue status:** running",
  "",
].join("\n");

describe("Plan-field drift warnings (plan-index, validate handoff)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("plan-index names the unnamed in_progress plan and the queue cursor that wins", async () => {
    const lines = await planFieldDriftWarnings(await workspace(DRIFTED));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^warning: `lost\.plan\.md` has an in_progress to-do/);
    expect(lines[1]).toMatch(/^warning: Queue cursor names `zzz\.plan\.md`/);
  });

  it("no drift, no warning", async () => {
    const root = await workspace("- **Plan:** `lost.plan.md`\n");
    expect(await planFieldDriftWarnings(root)).toEqual([]);
  });

  it("validate handoff reports both codes", async () => {
    const root = await workspace(DRIFTED);
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      out.push(String(line));
    });
    const subs = validateCommand.subCommands as unknown as Record<
      string,
      { run: (ctx: { args: Record<string, unknown> }) => Promise<void> }
    >;
    const handoff = subs.handoff as (typeof subs)[string];
    await handoff.run({ args: { cwd: root, json: true } });
    const result = JSON.parse(out[0] ?? "{}") as { ok: boolean; warnings: { code: string }[] };
    expect(result.ok).toBe(false);
    expect(result.warnings.map((w) => w.code)).toEqual([
      "queue-cursor-wins-plan-field",
      "in-progress-plan-not-named",
    ]);
  });
});
