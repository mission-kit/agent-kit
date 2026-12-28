import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MODEL_INVOCATION_DISABLED } from "../generator/claude-command-adapters.js";
import { codexHookGroups } from "../generator/codex-hooks.js";
import { CODEX_ADAPTER_MARKER, renderCodexSkill } from "../generator/codex-skill-adapters.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { codexHarness } from "./codex.js";
import { selectHarnesses } from "./selection.js";
import { coversPath } from "./types.js";

const HOOKS = ".codex/hooks.json";
const LEDGER = ".cursor/agent-kit.codex-hooks.json";
const NO_PATH = { env: { PATH: "" }, platform: "linux" as const };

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

async function repo(commands: readonly string[] = ["git-prod", "handoff"]) {
  const root = await makeTempDir("ak-harness-codex-");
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

describe("Codex skill pointers", () => {
  it("name the contract file, the skill form of the command and the stops", () => {
    const skill = renderCodexSkill({ name: "handoff", description: "a: b" });
    expect(skill).toMatch(/^---\nname: handoff\ndescription: "a: b"\n---\n/);
    expect(skill).toContain("Read `.cursor/commands/handoff.md` in this repository now");
    expect(skill).toContain("The text after `$handoff` in the message");
    expect(skill).toContain(CODEX_ADAPTER_MARKER);
    expect(skill).toContain("Never `/git-prod` without an explicit operator yes.");
    expect(Buffer.byteLength(skill)).toBeLessThan(1400);
  });

  it("keep the model from starting the commands only the operator starts", async () => {
    const names = [...MODEL_INVOCATION_DISABLED, "handoff"];
    const root = await repo(names);
    await codexHarness.write({ rootDir: root });
    for (const name of names) {
      const policy = await read(root, `.agents/skills/${name}/agents/openai.yaml`).catch(() => "");
      const skill = await read(root, `.agents/skills/${name}/SKILL.md`);
      const guarded = MODEL_INVOCATION_DISABLED.has(name);
      expect(policy.includes("\n  allow_implicit_invocation: false\n"), name).toBe(guarded);
      expect(skill.includes("\ndisable-model-invocation: true\n"), name).toBe(guarded);
    }
  });
});

describe.skipIf(process.platform === "win32")("Codex hook commands", () => {
  const commands = codexHookGroups().map(({ group }) =>
    String((group.hooks as Array<{ command: string }>)[0]?.command),
  );
  const command = (index: number) => commands[index] ?? "";

  /** A repository whose resolver reports the folder it was given and the CLI arguments. */
  async function kitRepo(kitRel = "."): Promise<string> {
    const root = await makeTempDir("ak codex 'hook' ");
    execFileSync("git", ["init", "-q"], { cwd: root });
    await put(
      root,
      path.posix.join(kitRel, ".cursor/hooks/agent/resolve-agent-kit.sh"),
      'resolve_agent_kit() { return 0; }\nrun_agent_kit() { printf "%s|%s|%s" "$_AGENT_KIT_HOOK_ROOT" "$PWD" "$*"; exit 0; }\n',
    );
    return root;
  }
  const run = (cwd: string, text: string) =>
    execFileSync("sh", ["-c", text], { cwd, encoding: "utf8" });

  it.each([
    ["the repository root", ".", "."],
    ["a subfolder", ".", "sub/deep"],
    ["a kit below the Git root", "apps/web", "apps/web/src"],
  ])("find the kit from %s", async (_name, kitRel, cwdRel) => {
    const root = await kitRepo(kitRel);
    await mkdir(path.join(root, cwdRel), { recursive: true });
    const kit = path.join(root, kitRel);
    expect(run(path.join(root, cwdRel), command(0))).toBe(
      `${kit}|${kit}|hook session-start --format codex`,
    );
    expect(run(path.join(root, cwdRel), command(1))).toBe(
      `${kit}|${kit}|guard shell --format codex`,
    );
  });

  it("do not look above the Git root, and the guard then prints nothing", async () => {
    const outer = await kitRepo();
    const inner = path.join(outer, "vendor/inner");
    await mkdir(inner, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: inner });
    expect(run(inner, command(0))).toContain("no kit context and no shell guard");
    expect(run(inner, command(1))).toBe("");
  });
});

describe("Codex harness", () => {
  it("writes only files it owns, twice the same", async () => {
    const root = await repo();
    const before = await tree(root);
    const { files, skippedSymlink } = await codexHarness.write({ rootDir: root });
    const added = (await tree(root)).filter((rel) => !before.includes(rel));
    const own = added.filter((rel) => rel !== ".cursor/agent-kit.managed-hashes.json");
    expect(own).toEqual([
      ".agents/skills/git-prod/SKILL.md",
      ".agents/skills/git-prod/agents/openai.yaml",
      ".agents/skills/handoff/SKILL.md",
      HOOKS,
      LEDGER,
    ]);
    expect(files.map((f) => f.path).sort()).toEqual(own);
    expect(own.every((rel) => coversPath(codexHarness.owns, rel))).toBe(true);
    expect(skippedSymlink).toEqual([]);
    expect(await codexHarness.hasFiles(root)).toBe(true);

    const contents = await Promise.all(added.map((rel) => read(root, rel)));
    await codexHarness.write({ rootDir: root });
    expect(await Promise.all(added.map((rel) => read(root, rel)))).toEqual(contents);
    expect((await codexHarness.refresh({ rootDir: root, selected: true })).written).toEqual([]);
  });

  it("keeps the user's hooks and an edited skill", async () => {
    const root = await repo();
    const mine = { hooks: { Stop: [{ hooks: [{ type: "command", command: "./a.sh" }] }] } };
    await put(root, HOOKS, JSON.stringify(mine));
    await codexHarness.write({ rootDir: root });
    const hooks = JSON.parse(await read(root, HOOKS)).hooks;
    expect(hooks.Stop).toEqual(mine.hooks.Stop);
    expect(Object.keys(hooks).sort()).toEqual(["PreToolUse", "SessionStart", "Stop"]);
    await put(root, ".agents/skills/handoff/SKILL.md", "mine\n");
    await codexHarness.refresh({ rootDir: root, selected: true });
    expect(await read(root, ".agents/skills/handoff/SKILL.md")).toBe("mine\n");
  });

  it("does not touch a hooks file it cannot read, and prints the steps", async () => {
    const root = await repo();
    await put(root, HOOKS, "not json");
    const { files } = await codexHarness.write({ rootDir: root });
    expect(await read(root, HOOKS)).toBe("not json");
    expect(files.map((f) => f.path)).not.toContain(HOOKS);
    expect(printed.join("\n")).toContain("guard shell --format codex");
  });

  it.skipIf(process.platform === "win32")("writes nothing through a symlink", async () => {
    const root = await repo();
    const outside = await makeTempDir("ak-codex-outside-");
    await symlink(outside, path.join(root, ".codex"));
    await symlink(outside, path.join(root, ".agents"));
    expect((await codexHarness.write({ rootDir: root })).skippedSymlink).toEqual(
      expect.arrayContaining([HOOKS, ".agents/skills/handoff/SKILL.md"]),
    );
    expect(await tree(outside)).toEqual([]);
  });

  it("remove takes back a fresh write, folders included, and keeps what the user has", async () => {
    const root = await repo();
    await put(root, ".agents/skills/mine/SKILL.md", "Hello\n");
    await codexHarness.write({ rootDir: root });
    const edited = ".agents/skills/handoff/SKILL.md";
    await put(root, edited, `${await read(root, edited)}\nMy note\n`);
    expect((await codexHarness.remove(root, [])).kept).toEqual([edited]);
    expect(await readdir(path.join(root, ".agents/skills"))).toEqual(["handoff", "mine"]);
    expect(await tree(root)).not.toContain(HOOKS);
    expect(await tree(root)).not.toContain(LEDGER);
  });
});

describe("Codex detection", () => {
  const detect = (root: string) => codexHarness.detect(root, NO_PATH);

  it("counts neither the kit's own files nor a skill other agents read", async () => {
    const root = await repo();
    await put(root, ".agents/skills/mine/SKILL.md", "Hello\n");
    expect(await detect(root)).toBeNull();
    await codexHarness.write({ rootDir: root });
    expect(await detect(root)).toBeNull();
  });

  it.each([
    [".codex/config.toml", 'model = "x"\n'],
    [HOOKS, '{"hooks":{"Stop":[{"hooks":[]}]}}'],
  ])("counts %s as use", async (rel, content) => {
    const root = await repo();
    await put(root, rel, content);
    expect(await detect(root)).toEqual({ source: `found ${rel}` });
  });

  it("an update of a manifest from before the list only names Codex", async () => {
    const root = await repo();
    await put(root, ".codex/config.toml", 'model = "x"\n');
    const select = (command: "install" | "update") =>
      selectHarnesses(root, { command, flags: {}, harnesses: [codexHarness], detect: NO_PATH });
    const update = await select("update");
    expect(update.record).toEqual([]);
    expect(update.notices.map((n) => n.text)).toEqual([
      "Codex detected (found .codex/config.toml), but it is not in the harness list: nothing was written. Use --codex to add Codex.",
    ]);
    expect((await select("install")).record).toEqual(["codex"]);
  });
});

describe.skipIf(process.platform === "win32")("Codex report", () => {
  let root: string;
  let home: string;
  const report = async () => (await codexHarness.report(root)).map((a) => a.text);

  beforeEach(async () => {
    root = await repo();
    home = await makeTempDir("ak-codex-home-");
    const bin = await makeTempDir("ak-codex-bin-");
    await put(bin, "codex", "#!/bin/sh\n", 0o755);
    vi.stubEnv("CODEX_HOME", home);
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
    await put(
      root,
      "node_modules/.bin/agent-kit",
      `#!/bin/sh\nprintf '%s' '{"hookSpecificOutput":{"permissionDecision":"deny"}}'\n`,
      0o755,
    );
  });

  const approve = () =>
    put(
      home,
      "config.toml",
      `[hooks.state."${path.join(root, HOOKS)}:session_start:0:0"]\ntrusted_hash = "sha256:x"\n`,
    );

  it("is silent without the kit's files", async () => {
    expect(await report()).toEqual([]);
  });

  it("asks for the approval, and is silent after it", async () => {
    await codexHarness.write({ rootDir: root });
    expect(await report()).toEqual([
      expect.stringMatching(/wait for your approval.*start `codex` here/),
    ]);
    await approve();
    expect(await report()).toEqual([]);
  });

  it("does not guess about the approval in a linked worktree", async () => {
    await codexHarness.write({ rootDir: root });
    await put(root, ".git", "gitdir: /elsewhere\n");
    expect(await report()).toEqual([]);
  });

  it("names a missing skill as the person types it", async () => {
    await codexHarness.write({ rootDir: root });
    await approve();
    await rm(path.join(root, ".agents/skills/handoff"), { recursive: true });
    expect(await report()).toEqual([
      expect.stringMatching(/skills missing .* 1 of 2 \(\$handoff\).*update --codex/),
    ]);
  });
});
