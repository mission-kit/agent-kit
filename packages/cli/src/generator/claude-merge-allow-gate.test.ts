import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import { INTERACTIVE_ALLOW_RULES, isMergeAllowRow } from "./claude-permissions.js";
import {
  CLAUDE_SETTINGS_REL,
  formatMergeAllowNoCli,
  formatPermissionsChanged,
  type MergeAllowGate,
  writeClaudeSessionStartHook,
} from "./claude-session-start-hook.js";
import { loadClaudeSettingsLedger } from "./claude-settings-ledger.js";

// Public issue #172: with no CLI for the guard hook, the merge allow rows have nothing
// behind them, so they land only after a yes from the user.

async function allowRows(root: string): Promise<string[]> {
  const parsed = JSON.parse(await readFile(path.join(root, CLAUDE_SETTINGS_REL), "utf8"));
  return (parsed.permissions?.allow ?? []) as string[];
}

function gate(
  resolvable: boolean,
  answer: boolean | null,
): MergeAllowGate & {
  asked: ReturnType<typeof vi.fn>;
} {
  const asked = vi.fn(async () => answer === true);
  return {
    cliResolvable: async () => resolvable,
    confirm: answer === null ? null : asked,
    asked,
  };
}

describe("merge allow gate (no CLI for the guard hook)", () => {
  it("writes the rows without asking when the CLI resolves", async () => {
    const root = await makeTempDir("ak-gate-resolvable-");
    const g = gate(true, false);
    const result = await writeClaudeSessionStartHook(root, { mergeAllowGate: g });
    expect(g.asked).not.toHaveBeenCalled();
    expect(result.hookCliMissing).toBeUndefined();
    expect(result.mergeAllowNoCli).toBeUndefined();
    expect(await allowRows(root)).toEqual([...INTERACTIVE_ALLOW_RULES]);
  });

  it("non-interactive: leaves the rows out and out of the ledger, keeps the deny rows and hooks", async () => {
    const root = await makeTempDir("ak-gate-noninteractive-");
    const result = await writeClaudeSessionStartHook(root, { mergeAllowGate: gate(false, null) });
    expect(result.hookCliMissing).toBe(true);
    expect(result.mergeAllowNoCli).toEqual([...INTERACTIVE_ALLOW_RULES]);
    expect(result.mergeAllowWithoutCli).toBeUndefined();
    expect((await allowRows(root)).filter(isMergeAllowRow)).toEqual([]);
    const body = JSON.parse(await readFile(path.join(root, CLAUDE_SETTINGS_REL), "utf8"));
    expect(body.permissions.deny.length).toBeGreaterThan(0);
    expect(body.hooks.PreToolUse).toHaveLength(1);
    const ledger = await loadClaudeSettingsLedger(root);
    expect(ledger?.allowRowsWritten ?? []).toEqual([]);
    const [line] = formatMergeAllowNoCli(result, "agent-kit update --claude");
    expect(line).toContain("not written");
    expect(line).toContain("npm i -D @dadado/agent-kit-cli");
  });

  it("interactive no: same as non-interactive, and the user was asked once with the rows", async () => {
    const root = await makeTempDir("ak-gate-no-");
    const g = gate(false, false);
    const result = await writeClaudeSessionStartHook(root, { mergeAllowGate: g });
    expect(g.asked).toHaveBeenCalledTimes(1);
    expect(g.asked).toHaveBeenCalledWith([...INTERACTIVE_ALLOW_RULES]);
    expect(result.mergeAllowNoCli).toEqual([...INTERACTIVE_ALLOW_RULES]);
    expect((await allowRows(root)).filter(isMergeAllowRow)).toEqual([]);
  });

  it("interactive yes: writes the rows and the change report says the guard cannot run", async () => {
    const root = await makeTempDir("ak-gate-yes-");
    const result = await writeClaudeSessionStartHook(root, { mergeAllowGate: gate(false, true) });
    expect(result.mergeAllowNoCli).toBeUndefined();
    expect(result.mergeAllowWithoutCli).toEqual([...INTERACTIVE_ALLOW_RULES]);
    const lines = formatPermissionsChanged(result.permissionChanges ?? [], {
      mergeAllowWithoutGuard: result.mergeAllowWithoutGuard ?? [],
      hookCliMissing: result.hookCliMissing,
    });
    const mergeLines = lines.filter((l) => l.includes("+ allow"));
    expect(mergeLines).toHaveLength(INTERACTIVE_ALLOW_RULES.length);
    for (const l of mergeLines) {
      expect(l).toContain("the guard hook cannot run");
      expect(l).not.toContain("compensating control");
    }
  });

  it("does not ask when the rows are already there, and reports them as unguarded", async () => {
    const root = await makeTempDir("ak-gate-present-");
    await writeClaudeSessionStartHook(root); // a 6.35.0-style write: rows and ledger
    const g = gate(false, false);
    const result = await writeClaudeSessionStartHook(root, { mergeAllowGate: g });
    expect(g.asked).not.toHaveBeenCalled();
    expect(result.mergeAllowNoCli).toBeUndefined();
    expect(result.mergeAllowWithoutCli).toEqual([...INTERACTIVE_ALLOW_RULES]);
    expect(await allowRows(root)).toEqual([...INTERACTIVE_ALLOW_RULES]);
  });

  it("round trip: rows held back, then added by the next run once the CLI resolves", async () => {
    const root = await makeTempDir("ak-gate-roundtrip-");
    await writeClaudeSessionStartHook(root, { mergeAllowGate: gate(false, null) });
    expect((await allowRows(root)).filter(isMergeAllowRow)).toEqual([]);
    const result = await writeClaudeSessionStartHook(root, { mergeAllowGate: gate(true, null) });
    expect(result.mergeAllowNoCli).toBeUndefined();
    expect(await allowRows(root)).toEqual([...INTERACTIVE_ALLOW_RULES]);
    const ledger = await loadClaudeSettingsLedger(root);
    expect([...(ledger?.allowRowsWritten ?? [])].sort()).toEqual(
      [...INTERACTIVE_ALLOW_RULES].sort(),
    );
  });

  it("leaves a user's own allow rows alone when it holds the kit rows back", async () => {
    const root = await makeTempDir("ak-gate-user-rows-");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(
      path.join(root, CLAUDE_SETTINGS_REL),
      `${JSON.stringify({ permissions: { allow: ["Bash(ls)"] } }, null, 2)}\n`,
    );
    await writeClaudeSessionStartHook(root, { mergeAllowGate: gate(false, null) });
    expect(await allowRows(root)).toEqual(["Bash(ls)"]);
  });
});
