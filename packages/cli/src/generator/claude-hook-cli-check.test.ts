import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import { CLAUDE_SETTINGS_REL, writeClaudeSessionStartHook } from "./claude-session-start-hook.js";

// Public issue #172: with no CLI for the guard hook, the run says the hooks are off and
// names the user's own merge allow rows, which then have no guard behind them.

describe("hookCliCheck", () => {
  it("reports nothing when the CLI resolves", async () => {
    const root = await makeTempDir("ak-hook-cli-ok-");
    const result = await writeClaudeSessionStartHook(root, { hookCliCheck: async () => true });
    expect(result.hookCliMissing).toBeUndefined();
    expect(result.mergeAllowWithoutCli).toBeUndefined();
  });

  it("reports the missing CLI, with no merge row of the kit to name", async () => {
    const root = await makeTempDir("ak-hook-cli-missing-");
    const result = await writeClaudeSessionStartHook(root, { hookCliCheck: async () => false });
    expect(result.hookCliMissing).toBe(true);
    expect(result.mergeAllowWithoutCli).toBeUndefined();
  });

  it("names a merge allow row of the user, and leaves it in the file", async () => {
    const root = await makeTempDir("ak-hook-cli-user-row-");
    const row = "Bash(gh pr merge:*)";
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(
      path.join(root, CLAUDE_SETTINGS_REL),
      JSON.stringify({ permissions: { allow: [row] } }),
    );
    const result = await writeClaudeSessionStartHook(root, { hookCliCheck: async () => false });
    expect(result.mergeAllowWithoutCli).toEqual([row]);
    expect(result.permissionChanges?.filter((c) => c.kind === "allow")).toEqual([]);
  });
});
