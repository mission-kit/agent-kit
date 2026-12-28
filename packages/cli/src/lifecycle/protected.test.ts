import { describe, expect, it } from "vitest";
import { splitProtected } from "./protected.js";

describe("splitProtected", () => {
  it("counts what install lists as the kit's, and overrides always as yours", () => {
    const { yours, kit } = splitProtected(
      {
        schemaVersion: 1,
        version: "6.38.1",
        protected: [
          ".cursor/memory/**",
          ".cursor/context/**",
          ".claude/commands/run-plan.md",
          "CLAUDE.md",
          ".cursor/rules/house.mdc",
        ],
        overrides: [{ path: "CLAUDE.md" }],
      },
      ["AGENTS.md", "CLAUDE.md", ".claude/commands/"],
    );
    expect(yours).toEqual(["CLAUDE.md", ".cursor/rules/house.mdc"]);
    expect(kit).toEqual([
      ".cursor/memory/**",
      ".cursor/context/**",
      ".claude/commands/run-plan.md",
    ]);
  });
});
