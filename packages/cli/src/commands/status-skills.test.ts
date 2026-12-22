import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import { countCoreSkills, formatSkillCounts } from "./status.js";

describe("status skills line (issue #172)", () => {
  it("counts core skills on disk, not only the manifest's pack skills", async () => {
    const root = await makeTempDir("ak-status-skills-");
    const core = path.join(root, ".cursor", "skills", "core");
    for (const [dir, files] of [
      ["qa", ["SKILL.md", "checklist.md"]],
      ["hitl-gates", ["SKILL.md", "procedures.md", "run-plan-tick-contract.md"]],
      ["agent-kit-onboard", ["procedure.md"]],
    ] as const) {
      await mkdir(path.join(core, dir), { recursive: true });
      for (const f of files) await writeFile(path.join(core, dir, f), "x");
    }
    const counts = await countCoreSkills(root);
    expect(counts).toEqual({ skills: 2, files: 6 });
    expect(formatSkillCounts(counts, [])).toBe("2 core (6 files), 0 pack");
    expect(formatSkillCounts(counts, ["a", "b"])).toBe("2 core (6 files), 2 pack");
  });

  it("reads zero without a core skills tree", async () => {
    const root = await makeTempDir("ak-status-skills-empty-");
    expect(await countCoreSkills(root)).toEqual({ skills: 0, files: 0 });
  });
});
