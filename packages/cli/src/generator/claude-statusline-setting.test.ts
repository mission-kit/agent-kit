import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import {
  CLAUDE_SETTINGS_LEDGER_REL,
  loadClaudeSettingsLedger,
  saveClaudeSettingsLedger,
} from "./claude-settings-ledger.js";
import {
  buildKitStatusLineEntry,
  formatStatusLineSkip,
  KIT_STATUSLINE_COMMAND,
  mergeKitStatusLine,
  planKitStatusLineDrift,
  userClaudeSettingsPath,
  writeKitStatusLine,
} from "./claude-statusline-setting.js";

const KIT = buildKitStatusLineEntry();
const none = { project: null, local: null, user: null };

describe("mergeKitStatusLine", () => {
  it("writes the kit entry into an absent or empty project file, keeping other keys", () => {
    const fresh = mergeKitStatusLine(none);
    expect(fresh.status).toBe("applied");
    if (fresh.status !== "applied") return;
    expect(JSON.parse(fresh.content)).toEqual({ statusLine: KIT });
    expect(KIT).toEqual({ type: "command", command: "agent-kit statusline", refreshInterval: 5 });

    const kept = mergeKitStatusLine({ ...none, project: JSON.stringify({ hooks: { x: 1 } }) });
    if (kept.status !== "applied") throw new Error(kept.status);
    expect(JSON.parse(kept.content)).toEqual({ hooks: { x: 1 }, statusLine: KIT });
  });

  it("never overwrites an operator statusLine at the project level, even one that chains the kit command", () => {
    const own = { type: "command", command: "~/bin/line.sh" };
    expect(mergeKitStatusLine({ ...none, project: JSON.stringify({ statusLine: own }) })).toEqual({
      status: "skipped-existing",
      level: "project",
    });
    const chained = { type: "command", command: "agent-kit statusline; git branch --show-current" };
    expect(
      mergeKitStatusLine({ ...none, project: JSON.stringify({ statusLine: chained }) }).status,
    ).toBe("skipped-existing");
  });

  it("skips a new write when local or user settings set statusLine", () => {
    const line = JSON.stringify({ statusLine: { type: "command", command: "x" } });
    expect(mergeKitStatusLine({ ...none, local: line })).toEqual({
      status: "skipped-existing",
      level: "local",
    });
    expect(mergeKitStatusLine({ ...none, user: line })).toEqual({
      status: "skipped-existing",
      level: "user",
    });
  });

  it("skips when any level is not valid JSON", () => {
    expect(mergeKitStatusLine({ ...none, project: "{" })).toEqual({
      status: "skipped-unparseable",
      level: "project",
    });
    expect(mergeKitStatusLine({ ...none, local: "[]" }).status).toBe("skipped-unparseable");
    expect(mergeKitStatusLine({ ...none, user: "nope" })).toEqual({
      status: "skipped-unparseable",
      level: "user",
    });
  });

  it("leaves a current kit entry unchanged and refreshes a drifted one", () => {
    const current = JSON.stringify({ statusLine: KIT });
    expect(mergeKitStatusLine({ ...none, project: current }).status).toBe("unchanged");
    const drifted = JSON.stringify({ a: 1, statusLine: { ...KIT, refreshInterval: 60 } });
    const res = mergeKitStatusLine({ ...none, project: drifted });
    if (res.status !== "refreshed") throw new Error(res.status);
    expect(JSON.parse(res.content)).toEqual({ a: 1, statusLine: KIT });
  });
});

describe("formatStatusLineSkip", () => {
  it("is one line naming the file and how to chain", () => {
    const line = formatStatusLineSkip("skipped-existing", "user");
    expect(line).toContain("~/.claude/settings.json");
    expect(line).toContain(KIT_STATUSLINE_COMMAND);
    expect(line).not.toContain("\n");
  });
});

describe("userClaudeSettingsPath", () => {
  it("honors CLAUDE_CONFIG_DIR, else ~/.claude", () => {
    expect(userClaudeSettingsPath({ CLAUDE_CONFIG_DIR: "/c" }, "/h")).toBe("/c/settings.json");
    expect(userClaudeSettingsPath({}, "/h")).toBe("/h/.claude/settings.json");
  });
});

describe("writeKitStatusLine", () => {
  let root: string;
  let user: string;
  const settings = () => path.join(root, ".claude", "settings.json");

  beforeEach(async () => {
    root = await makeTempDir("ak-statusline-root-");
    user = path.join(await makeTempDir("ak-statusline-home-"), "settings.json");
  });

  it("writes the entry and records it in the ledger once", async () => {
    const first = await writeKitStatusLine(root, { userSettingsPath: user });
    expect(first).toMatchObject({ status: "applied", ledgerPath: CLAUDE_SETTINGS_LEDGER_REL });
    expect(JSON.parse(await readFile(settings(), "utf8")).statusLine).toEqual(KIT);
    expect((await loadClaudeSettingsLedger(root))?.statusLineWritten).toEqual([
      KIT_STATUSLINE_COMMAND,
    ]);
    const second = await writeKitStatusLine(root, { userSettingsPath: user });
    expect(second.status).toBe("unchanged");
    expect(second.ledgerPath).toBeUndefined();
  });

  it("skips with a chain hint when the user level sets statusLine, writing nothing", async () => {
    await writeFile(user, JSON.stringify({ statusLine: { type: "command", command: "mine" } }));
    const res = await writeKitStatusLine(root, { userSettingsPath: user });
    expect(res.status).toBe("skipped-existing");
    expect(res.message).toContain("~/.claude/settings.json");
    await expect(readFile(settings(), "utf8")).rejects.toThrow();
    expect(await loadClaudeSettingsLedger(root)).toBeNull();
  });

  it("skips when settings.local.json sets statusLine", async () => {
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(
      path.join(root, ".claude", "settings.local.json"),
      JSON.stringify({ statusLine: { type: "command", command: "x" } }),
    );
    expect((await writeKitStatusLine(root, { userSettingsPath: user })).status).toBe(
      "skipped-existing",
    );
  });

  it("writes again after a ledger-recorded deletion (the flag is an explicit request)", async () => {
    await saveClaudeSettingsLedger(root, { statusLineWritten: [KIT_STATUSLINE_COMMAND] });
    const res = await writeKitStatusLine(root, { userSettingsPath: user });
    expect(res.status).toBe("applied");
    expect(res.ledgerPath).toBeUndefined();
  });

  it("refuses a symlinked .claude/ directory", async () => {
    const outside = await makeTempDir("ak-statusline-out-");
    await symlink(outside, path.join(root, ".claude"));
    expect((await writeKitStatusLine(root, { userSettingsPath: user })).status).toBe(
      "skipped-symlink",
    );
  });
});

describe("ledger: statusLineWritten survives a hook-path save", () => {
  it("a later save without the field keeps it", async () => {
    const root = await makeTempDir("ak-statusline-ledger-");
    await saveClaudeSettingsLedger(root, { statusLineWritten: [KIT_STATUSLINE_COMMAND] });
    const after = await saveClaudeSettingsLedger(root, { denyRowsWritten: ["Bash(a)"] });
    expect(after.statusLineWritten).toEqual([KIT_STATUSLINE_COMMAND]);
  });
});

describe("planKitStatusLineDrift", () => {
  it("reports only a drifted kit entry", async () => {
    const root = await makeTempDir("ak-statusline-drift-");
    expect(await planKitStatusLineDrift(root)).toBeNull();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    const file = path.join(root, ".claude", "settings.json");
    await writeFile(file, JSON.stringify({ statusLine: KIT }));
    expect(await planKitStatusLineDrift(root)).toBeNull();
    await writeFile(file, JSON.stringify({ statusLine: { type: "command", command: "mine" } }));
    expect(await planKitStatusLineDrift(root)).toBeNull();
    await writeFile(file, JSON.stringify({ statusLine: { ...KIT, refreshInterval: 1 } }));
    expect(await planKitStatusLineDrift(root)).toContain("--claude-statusline");
  });
});
