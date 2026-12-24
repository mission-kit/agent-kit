import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  QWEN_ADAPTER_MARKER,
  renderQwenCommandAdapter,
} from "../generator/qwen-command-adapters.js";
import { L0_ARTIFACTS } from "../lifecycle/l0.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { kitSlash } from "../utils/qwen-commands.js";
import { assessClaudeCommandAdapters } from "./claude-report.js";
import { qwenHarness } from "./qwen.js";
import { selectHarnesses } from "./selection.js";
import { coversPath } from "./types.js";

const SETTINGS = ".qwen/settings.json";
const LEDGER = ".cursor/agent-kit.qwen-settings.json";
const NO_PATH = { env: { PATH: "" }, platform: "linux" as const };

/** Commands, aliases and bundled skills of Qwen Code 0.30.8 (read from the installed package). */
const QWEN_BUILT_INS = new Set(
  `about advisor agent-delegation agents approval-mode arena auth autofix-pr batch batch-api
  branch btw bug clear commit compress compress-fast config connect context context-window
  coordinate copy curator dataviz diff dir directory docs doctor dream editor effort exit export
  extension-creator extensions forget fork goal goal-draft help history hooks ide import-config
  init insight language learn login logout loop lsp mcp memory model new output-style peers
  permissions plan pr qc-helper quit recap reload-plugins remember rename reset restore resume
  review rewind rollback settings setup-github simplify skills stats status statusline stuck
  summarize summary tag tasks terminal-setup theme tools trust update upgrade usage vim voice
  workflow-authoring workflow-creator workflows zvec-grep-install`.split(/\s+/),
);

async function put(root: string, rel: string, content = "x\n", mode = 0o644): Promise<void> {
  await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await writeFile(path.join(root, rel), content, { mode });
}
const read = (root: string, rel: string) => readFile(path.join(root, rel), "utf8");

async function tree(root: string): Promise<string[]> {
  const files = await readdir(root, { recursive: true, withFileTypes: true });
  return files
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
    .map((rel) => rel.split(path.sep).join("/"))
    .sort();
}

async function repo(commands: readonly string[] = ["handoff", "summary", "update"]) {
  const root = await makeTempDir("ak-harness-qwen-");
  for (const name of commands) {
    await put(root, `.cursor/commands/${name}.md`, `---\ndescription: ${name}\n---\nBody\n`);
  }
  return root;
}

let printed: string[];
beforeEach(() => {
  printed = [];
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => {
      printed.push(parts.map(String).join(" "));
    });
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Qwen Code pointers", () => {
  it("shadow no Qwen Code command, for every command the kit installs", async () => {
    const names = L0_ARTIFACTS.map((a) => /\/commands\/([^/]+)\.md$/.exec(a.target)?.[1]).filter(
      (name): name is string => name !== undefined,
    );
    expect(names.length).toBeGreaterThan(20);
    const root = await repo(names);
    await qwenHarness.write({ rootDir: root });
    const written = (await readdir(path.join(root, ".qwen/commands"))).map((f) => f.slice(0, -3));
    expect(written).toHaveLength(names.length);
    expect(written.filter((name) => QWEN_BUILT_INS.has(name))).toEqual([]);
    expect(names.filter((name) => QWEN_BUILT_INS.has(name)).sort()).toEqual(["summary", "update"]);
    expect(written).toEqual(expect.arrayContaining(["agent-kit-summary", "agent-kit-update"]));
  });

  it("are short, name the contract file and the right command", async () => {
    const pointer = renderQwenCommandAdapter({ name: "update", description: "a: b" });
    expect(pointer).toContain('description: "a: b"');
    expect(pointer).toContain("Read `.cursor/commands/update.md` in this repository now");
    expect(pointer).toContain("the contract for /agent-kit-update;");
    expect(pointer).toContain("`/agent-kit-summary` and `/agent-kit-update`");
    expect(pointer).toContain(QWEN_ADAPTER_MARKER);
    expect(Buffer.byteLength(pointer)).toBeLessThan(1200);
    // Qwen Code expands these in a command file: the pointer must not hold one.
    expect(pointer).not.toMatch(/!\{|@\{|\{\{/);
  });
});

it("names the update command by the agent the shell runs in", () => {
  expect(kitSlash("update", { QWEN_CODE_SESSION_ID: "1" })).toBe("/agent-kit-update");
  expect(kitSlash("handoff", { QWEN_CODE_SESSION_ID: "1" })).toBe("/handoff");
  expect(kitSlash("update", {})).toBe("/update");
});

describe("Qwen Code harness", () => {
  it("writes only files it owns, twice the same", async () => {
    const root = await repo();
    const before = await tree(root);
    const { files, skippedSymlink } = await qwenHarness.write({ rootDir: root });
    const added = (await tree(root)).filter((rel) => !before.includes(rel));
    const own = added.filter((rel) => rel !== ".cursor/agent-kit.managed-hashes.json");
    expect(own).toEqual([
      LEDGER,
      ".qwen/commands/agent-kit-summary.md",
      ".qwen/commands/agent-kit-update.md",
      ".qwen/commands/handoff.md",
      SETTINGS,
    ]);
    expect(files.map((f) => f.path).sort()).toEqual(own);
    expect(own.every((rel) => coversPath(qwenHarness.owns, rel))).toBe(true);
    expect(skippedSymlink).toEqual([]);
    expect(await qwenHarness.hasFiles(root)).toBe(true);

    const contents = await Promise.all(added.map((rel) => read(root, rel)));
    await qwenHarness.write({ rootDir: root });
    expect(await Promise.all(added.map((rel) => read(root, rel)))).toEqual(contents);
    expect((await qwenHarness.refresh({ rootDir: root, selected: true })).written).toEqual([]);
  });

  it("refreshes its own pointer and keeps an edited one", async () => {
    const root = await repo();
    await qwenHarness.write({ rootDir: root });
    await put(root, ".cursor/commands/handoff.md", "---\ndescription: other\n---\nBody\n");
    await put(root, ".qwen/commands/agent-kit-update.md", "mine\n");
    const { written } = await qwenHarness.refresh({ rootDir: root, selected: true });
    expect(written).toEqual([".qwen/commands/handoff.md"]);
    expect(await read(root, ".qwen/commands/handoff.md")).toContain("description: other");
    expect(await read(root, ".qwen/commands/agent-kit-update.md")).toBe("mine\n");
  });

  it("prints the manual steps for settings with comments and still writes the commands", async () => {
    const root = await repo();
    const mine = "{\n  // mine\n}\n";
    await put(root, SETTINGS, mine);
    const { files } = await qwenHarness.write({ rootDir: root });
    expect(await read(root, SETTINGS)).toBe(mine);
    expect(files.map((f) => f.path)).not.toContain(SETTINGS);
    expect(await tree(root)).toContain(".qwen/commands/handoff.md");
    expect(printed.join("\n")).toContain("guard shell --format qwen");
  });

  it.skipIf(process.platform === "win32")("writes nothing through a symlinked .qwen", async () => {
    const root = await repo();
    const outside = await makeTempDir("ak-qwen-outside-");
    await symlink(outside, path.join(root, ".qwen"));
    expect((await qwenHarness.write({ rootDir: root })).skippedSymlink).toContain(SETTINGS);
    const refreshed = await qwenHarness.refresh({ rootDir: root, selected: true });
    expect(refreshed.failure).toContain("symlink");
    expect(await tree(outside)).toEqual([]);
  });

  it("does not write when it is not selected, and names the drift", async () => {
    const root = await repo();
    await qwenHarness.write({ rootDir: root });
    const old = (await read(root, SETTINGS)).replace('"timeout": 15', '"timeout": 20');
    await put(root, SETTINGS, old);
    printed = [];
    expect(await qwenHarness.refresh({ rootDir: root, selected: false })).toEqual({ written: [] });
    expect(await read(root, SETTINGS)).toBe(old);
    expect(printed.join("\n")).toContain("update --qwen");
  });

  it("remove takes back a fresh write and keeps what the user has", async () => {
    const root = await repo();
    const mine = { hooks: { Stop: [{ hooks: [{ type: "command", command: "./a.sh" }] }] } };
    await put(root, SETTINGS, JSON.stringify(mine));
    await put(root, ".qwen/commands/mine.md", "Hello\n");
    await qwenHarness.write({ rootDir: root });
    const pointer = ".qwen/commands/handoff.md";
    await put(root, pointer, `${await read(root, pointer)}\nMy note\n`);
    expect((await qwenHarness.remove(root, [])).kept).toEqual([pointer]);
    expect((await tree(root)).filter((rel) => rel.startsWith(".qwen/"))).toEqual([
      pointer,
      ".qwen/commands/mine.md",
      SETTINGS,
    ]);
    expect(JSON.parse(await read(root, SETTINGS))).toEqual(mine);
    expect(await tree(root)).not.toContain(LEDGER);
  });
});

describe("Qwen Code detection", () => {
  const detect = (root: string) => qwenHarness.detect(root, NO_PATH);

  it("does not count the kit's own files", async () => {
    const root = await repo();
    expect(await detect(root)).toBeNull();
    await qwenHarness.write({ rootDir: root });
    expect(await detect(root)).toBeNull();
  });

  it.each([
    [SETTINGS, SETTINGS, '{"model":{"name":"x"}}'],
    [SETTINGS, SETTINGS, "{ // comment\n}"],
    [".qwen/commands/mine.md", ".qwen/commands/mine.md", "Hello\n"],
    [".qwen/skills/mine/SKILL.md", ".qwen/skills", "Hello\n"],
  ])("counts %s as use", async (rel, entry, content) => {
    const root = await repo();
    await put(root, rel, content);
    expect(await detect(root)).toEqual({ source: `found ${entry}` });
  });

  it.skipIf(process.platform === "win32")("needs an executable qwen on PATH", async () => {
    const root = await repo();
    const bin = await makeTempDir("ak-qwen-bin-");
    const env = { PATH: bin };
    await put(bin, "qwen", "#!/bin/sh\n");
    expect(await qwenHarness.detect(root, { env, platform: "linux" })).toBeNull();
    await rm(path.join(bin, "qwen"));
    await put(bin, "qwen", "#!/bin/sh\n", 0o755);
    expect(await qwenHarness.detect(root, { env, platform: "linux" })).toEqual({
      source: "`qwen` is on PATH",
    });
  });

  const select = (root: string, extra: Partial<Parameters<typeof selectHarnesses>[1]> = {}) =>
    selectHarnesses(root, {
      command: "install",
      flags: {},
      harnesses: [qwenHarness],
      ...extra,
      detect: { ...NO_PATH, ...extra.detect },
    });

  it("leaves protected settings alone until --qwen", async () => {
    const root = await repo();
    await put(root, SETTINGS, '{"model":{}}');
    const detectWith = { protectedGlobs: [".qwen/**"] };
    const refused = await select(root, { detect: detectWith });
    expect(refused.decisions[0]?.selected).toBe(false);
    expect(refused.notices[0]?.text).toContain("Use --qwen to add them.");
    const forced = await select(root, { detect: detectWith, flags: { qwen: true } });
    expect(forced.record).toEqual(["qwen"]);
  });

  it("an update of a manifest from before the list only names Qwen Code", async () => {
    const root = await repo();
    await put(root, SETTINGS, '{"model":{}}');
    const update = await select(root, { command: "update" });
    expect(update.record).toEqual([]);
    expect(update.decisions[0]?.selected).toBe(false);
    expect(update.notices.map((n) => n.text)).toEqual([
      "Qwen Code detected (found .qwen/settings.json), but it is not in the harness list: nothing was written. Use --qwen to add Qwen Code.",
    ]);
    expect((await select(root)).record).toEqual(["qwen"]);
  });
});

describe("Qwen Code report", () => {
  let root: string;
  let home: string;

  const report = async () => (await qwenHarness.report(root)).map((a) => a.text);
  const user = (rel: string, value: unknown) => put(home, rel, JSON.stringify(value));

  /** A CLI the hooks resolve; `deny` answers like a current one. */
  async function projectCli(answer: string): Promise<void> {
    await put(root, "node_modules/.bin/agent-kit", `#!/bin/sh\nprintf '%s' '${answer}'\n`, 0o755);
  }

  beforeEach(async () => {
    root = await repo();
    home = await makeTempDir("ak-qwen-home-");
    vi.stubEnv("QWEN_HOME", home);
    vi.stubEnv("QWEN_CODE_HOOK_APPROVALS_PATH", "");
    vi.stubEnv("QWEN_CODE_TRUSTED_FOLDERS_PATH", "");
    await projectCli('{"hookSpecificOutput":{"permissionDecision":"deny"}}');
  });

  it("is silent without the kit's files", async () => {
    expect(await report()).toEqual([]);
  });

  it("asks for the approval once, and is silent after it", async () => {
    await qwenHarness.write({ rootDir: root });
    expect(await report()).toEqual([
      expect.stringMatching(/wait for your approval.*start `qwen` here and approve/),
    ]);
    await user("hookApprovals.json", { [root]: { hash: "x", status: "approved" } });
    expect(await report()).toEqual([]);
    await user("hookApprovals.json", { [root]: { hash: "x", status: "rejected" } });
    expect(await report()).toEqual([expect.stringContaining("were rejected for this folder")]);
  });

  it("follows folder trust, the deepest rule first", async () => {
    await qwenHarness.write({ rootDir: root });
    await user("settings.json", { security: { folderTrust: { enabled: true } } });
    expect(await report()).toEqual([expect.stringContaining("does not trust this folder")]);
    await user("trustedFolders.json", { [root]: "TRUST_FOLDER" });
    expect(await report()).toEqual([]);
    await user("trustedFolders.json", {
      [path.dirname(root)]: "TRUST_FOLDER",
      [root]: "DO_NOT_TRUST",
    });
    expect(await report()).toEqual([expect.stringContaining("does not trust this folder")]);
  });

  it("names missing and stale pointers, not edited ones", async () => {
    await qwenHarness.write({ rootDir: root });
    await user("hookApprovals.json", { [root]: { status: "approved" } });
    await rm(path.join(root, ".qwen/commands/agent-kit-update.md"));
    await put(root, ".cursor/commands/handoff.md", "---\ndescription: other\n---\nBody\n");
    await put(root, ".cursor/commands/summary.md", "---\ndescription: other\n---\nBody\n");
    const edited = ".qwen/commands/agent-kit-summary.md";
    await put(root, edited, `${await read(root, edited)}\nMy note\n`);
    expect(await report()).toEqual([
      expect.stringMatching(/commands missing .* 1 of 3 \(\/agent-kit-update\).*update --qwen/),
      expect.stringMatching(/commands out of date .* 1 of 3 \(\/handoff\).*update --qwen/),
    ]);
  });

  it("keeps the other recorded coding agents in the command it recommends", async () => {
    await qwenHarness.write({ rootDir: root });
    await user("hookApprovals.json", { [root]: { status: "approved" } });
    await rm(path.join(root, ".qwen/commands/handoff.md"));
    const manifest = (harnesses: string[]) =>
      put(
        root,
        ".cursor/agent-kit.json",
        JSON.stringify({
          schemaVersion: 1,
          version: "6.36.0",
          installedAt: "2026-07-30T00:00:00.000Z",
          harnesses,
        }),
      );
    await manifest(["claude", "qwen"]);
    expect((await report())[0]).toContain("update --claude --qwen`");
    await put(root, ".claude/commands/agent-kit.md");
    const [claudeLine] = await assessClaudeCommandAdapters(root);
    expect(claudeLine).toContain("update --claude --qwen`");
    // Someone who chose Qwen Code only is not told to add the Claude Code commands.
    await manifest(["qwen"]);
    expect(await assessClaudeCommandAdapters(root)).toEqual([]);
  });

  it("names a CLI whose guard denies nothing", async () => {
    await qwenHarness.write({ rootDir: root });
    await user("hookApprovals.json", { [root]: { status: "approved" } });
    await projectCli("");
    expect(await report()).toEqual([expect.stringContaining("too old or a stale build")]);
  });

  it("names the user-level extension and how to remove it", async () => {
    await qwenHarness.write({ rootDir: root });
    await user("hookApprovals.json", { [root]: { status: "approved" } });
    await put(home, "extensions/agent-kit/commands/handoff.md");
    expect(await report()).toEqual([
      expect.stringContaining("`qwen extensions uninstall agent-kit`"),
    ]);
  });
});
