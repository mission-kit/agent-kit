import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INTERACTIVE_DENY_RULES } from "../generator/claude-permissions.js";
import { writeKitStatusLine } from "../generator/claude-statusline-setting.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { claudeHarness } from "./claude.js";
import { HARNESSES, harnessFlags } from "./registry.js";
import { coversPath } from "./types.js";

async function put(root: string, rel: string, content: string): Promise<void> {
  await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await writeFile(path.join(root, rel), content, "utf8");
}

async function tree(root: string): Promise<string[]> {
  const files = await readdir(root, { recursive: true, withFileTypes: true });
  return files
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
    .map((rel) => rel.split(path.sep).join("/"))
    .sort();
}

describe("Claude Code harness", () => {
  const USER_COMMAND = "---\ndescription: mine\n---\nHello\n";
  let root: string;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    root = await makeTempDir("ak-harness-claude-");
    for (const name of ["run-plan", "handoff"]) {
      await put(root, `.cursor/commands/${name}.md`, `---\ndescription: ${name}\n---\nBody\n`);
    }
    await put(root, ".claude/commands/mine.md", USER_COMMAND);
    await put(root, ".claude/commands/agent-kit.md", "kit-load\n");
  });
  afterEach(() => vi.restoreAllMocks());

  it("has unique ids across the registry", () => {
    const ids = HARNESSES.map((h) => h.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("reads only the harness flags out of the command arguments", () => {
    expect(harnessFlags({ claude: false, qwen: true, yes: true, cwd: "/r" })).toEqual({
      claude: false,
      qwen: true,
    });
    expect(harnessFlags({ claude: undefined, "claude-statusline": true })).toEqual({});
  });

  it("knows its files from the kit-load command, the user's files and a status line", async () => {
    await writeKitStatusLine(root, { userSettingsPath: path.join(root, "no-user-settings.json") });
    expect(await claudeHarness.hasFiles(root)).toBe(false);
    await claudeHarness.write({ rootDir: root });
    expect(await claudeHarness.hasFiles(root)).toBe(true);
    await claudeHarness.remove(root, []);
    expect(await claudeHarness.hasFiles(root)).toBe(false);
  });

  it("reports every file it writes, all of them under `owns`", async () => {
    const before = await tree(root);
    const { files, skippedSymlink } = await claudeHarness.write({ rootDir: root });
    const added = (await tree(root)).filter((rel) => !before.includes(rel));
    // The managed-hash ledger is shared with the kit core.
    const own = added.filter((rel) => rel !== ".cursor/agent-kit.managed-hashes.json");
    expect(files.map((f) => f.path).sort()).toEqual(own);
    expect(own.every((rel) => coversPath(claudeHarness.owns, rel))).toBe(true);
    expect(skippedSymlink).toEqual([]);
  });

  it("remove takes back a fresh write and leaves what the user has", async () => {
    await claudeHarness.write({ rootDir: root });
    await writeKitStatusLine(root, { userSettingsPath: path.join(root, "no-user-settings.json") });
    const { removed, kept } = await claudeHarness.remove(root, []);
    expect(kept).toEqual([]);
    expect(removed).toEqual([
      ".claude/commands/handoff.md",
      ".claude/commands/run-plan.md",
      ".claude/settings.json",
      ".cursor/agent-kit.claude-settings.json",
    ]);
    expect((await tree(root)).filter((rel) => rel.startsWith(".claude/"))).toEqual([
      ".claude/commands/agent-kit.md",
      ".claude/commands/mine.md",
    ]);
    expect(await readFile(path.join(root, ".claude/commands/mine.md"), "utf8")).toBe(USER_COMMAND);
    expect(await claudeHarness.remove(root, [])).toEqual({ removed: [], kept: [] });
  });

  it("remove keeps the user's settings, hooks and rows, and an edited adapter", async () => {
    const mine = {
      model: "opus",
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./check.sh" }] }],
        Stop: [],
      },
      permissions: { deny: ["Read(./.env)"], ask: ["Bash(curl *)"] },
    };
    await put(root, ".claude/settings.json", JSON.stringify(mine));
    await claudeHarness.write({ rootDir: root });
    const settings = path.join(root, ".claude/settings.json");
    const merged = await readFile(settings, "utf8");
    expect(merged).toContain(JSON.stringify(INTERACTIVE_DENY_RULES[0]));
    const adapter = path.join(root, ".claude/commands/run-plan.md");
    await writeFile(adapter, `${await readFile(adapter, "utf8")}\nMy note\n`, "utf8");

    const result = await claudeHarness.remove(root, []);
    expect(result.kept).toEqual([".claude/commands/run-plan.md"]);
    expect(await readFile(adapter, "utf8")).toContain("My note");
    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual(mine);
  });

  it("remove leaves paths another harness still uses, and an unreadable settings file", async () => {
    await claudeHarness.write({ rootDir: root });
    const first = await claudeHarness.remove(root, [".claude/commands/"]);
    expect(first.removed).toEqual([
      ".claude/settings.json",
      ".cursor/agent-kit.claude-settings.json",
    ]);
    expect(await tree(root)).toContain(".claude/commands/run-plan.md");

    await put(root, ".claude/settings.json", "{ nope");
    const second = await claudeHarness.remove(root, [".claude/commands/"]);
    expect(second).toEqual({ removed: [], kept: [".claude/settings.json"] });
  });

  it("refresh reports what it wrote, and nothing when not selected", async () => {
    const idle = await claudeHarness.refresh({ rootDir: root, selected: false });
    expect(idle).toEqual({ written: [] });
    const { written, failure } = await claudeHarness.refresh({ rootDir: root, selected: true });
    expect(failure).toBeUndefined();
    expect(written).toEqual([
      ".claude/settings.json",
      ".cursor/agent-kit.claude-settings.json",
      ".claude/commands/handoff.md",
      ".claude/commands/run-plan.md",
    ]);
  });
});
