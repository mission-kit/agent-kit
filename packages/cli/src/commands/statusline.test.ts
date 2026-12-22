import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeTempDirSync } from "../test-support/temp-dir.js";
import { CLI_HELP_GROUPS } from "../welcome/help-groups.js";
import { countPendingGates, renderStatuslineFor } from "./statusline.js";

function repo(files: Record<string, string>): string {
  const root = makeTempDirSync("statusline-");
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), body);
  }
  return root;
}

const PLAN = `---\nname: A\ntodos:\n  - id: a\n    content: "x"\n    status: completed\n  - id: b\n    content: "y"\n    status: in_progress\n---\n`;

describe("renderStatuslineFor", () => {
  it("reads HANDOFF and the plan from disk", () => {
    const root = repo({
      ".cursor/HANDOFF.md": "- **Plan:** `a.plan.md`\n",
      ".cursor/plans/a.plan.md": PLAN,
    });
    expect(renderStatuslineFor(root, { color: false })).toBe("a · 1/2 · running");
  });

  it("a pending gate-exit ticket turns the line yellow", () => {
    const root = repo({
      ".cursor/HANDOFF.md": "- **Plan:** `a.plan.md`\n",
      ".cursor/plans/a.plan.md": PLAN,
      ".cursor/context/gate-exit.json": JSON.stringify({ schema: 1, pending: [{}], skipped: [] }),
    });
    expect(renderStatuslineFor(root, { color: true })).toBe("a · 1/2 · \x1b[33mgate\x1b[0m");
  });

  it("an empty repository prints nothing (fail-open to an empty line)", () => {
    expect(renderStatuslineFor(repo({}), { color: true })).toBe("");
  });
});

describe("countPendingGates", () => {
  it("counts pending entries and treats junk as zero", () => {
    expect(countPendingGates(JSON.stringify({ pending: [1, 2] }))).toBe(2);
    expect(countPendingGates("{")).toBe(0);
    expect(countPendingGates(null)).toBe(0);
  });
});

describe("help groups", () => {
  it("lists statusline under DASHBOARD", () => {
    expect(CLI_HELP_GROUPS.find((g) => g.id === "dashboard")?.commands).toContain("statusline");
  });
});
