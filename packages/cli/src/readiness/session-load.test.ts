import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runDoctor } from "../commands/doctor.js";
import { buildSessionStartAdditionalContext } from "../hooks/session-start.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import {
  assessSessionLoad,
  listSkillLoad,
  parseSkillListing,
  runSessionLoadCheck,
  SESSION_LOAD_WARN_TOKENS,
  type SkillLoad,
} from "./session-load.js";

async function put(file: string, body: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body, "utf8");
}

const skill = (name: string, description: string, extra = "") =>
  `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n# Body\n`;

async function fixture(): Promise<{ cwd: string; home: string }> {
  return { cwd: await makeTempDir("ak-load-repo-"), home: await makeTempDir("ak-load-home-") };
}

describe("parseSkillListing", () => {
  it.each([
    ["plain", "description: one two", "one two"],
    ["quoted", 'description: "one: two"', "one: two"],
    ["folded block", "description: >-\n  one\n  two\nlicense: MIT", "one two"],
    ["literal block with a blank line", "description: |\n  one\n\n  two", "one  two"],
    ["plain value over two lines", "description: one\n  two", "one two"],
    ["nested key ignored", "metadata:\n  description: no", ""],
  ])("%s", (_label, line, expected) => {
    expect(parseSkillListing(`---\nname: x\n${line}\n---\nbody`, "dir")).toEqual({
      name: "x",
      description: expected,
    });
  });

  it("falls back to the folder name, reads CRLF and caps a long description", () => {
    expect(parseSkillListing("---\r\ndescription: hi\r\n---\r\n", "dir")).toEqual({
      name: "dir",
      description: "hi",
    });
    const long = parseSkillListing(skill("x", "d".repeat(5_000)), "dir");
    expect(long?.description).toHaveLength(1_536);
  });

  it("leaves out a skill the model cannot invoke, and a file without frontmatter", () => {
    expect(parseSkillListing(skill("x", "d", "disable-model-invocation: true\n"), "x")).toBeNull();
    expect(
      parseSkillListing(skill("x", "d", "disable-model-invocation: false\n"), "x"),
    ).not.toBeNull();
    expect(parseSkillListing("# no frontmatter", "x")).toBeNull();
    expect(parseSkillListing("---\nname: never closed\n", "x")).toBeNull();
  });
});

describe("listSkillLoad", () => {
  it("reads project, user, synced and Cursor skills; skips hidden, broken and repeated ones", async () => {
    const { cwd, home } = await fixture();
    const user = path.join(home, ".claude", "skills");
    await put(path.join(cwd, ".claude/skills/a/SKILL.md"), skill("a", "x".repeat(37)));
    await put(path.join(cwd, ".cursor/skills/core/c/SKILL.md"), skill("c", "short"));
    await put(path.join(user, "synced/account/s/SKILL.md"), skill("s", "short"));
    await put(path.join(user, ".trash/t/SKILL.md"), skill("t", "deleted"));
    await put(path.join(user, "broken/SKILL.md"), "not a skill");
    await mkdir(path.join(user, "isdir/SKILL.md"), { recursive: true });
    await symlink(path.join(cwd, ".claude/skills/a"), path.join(user, "a-link"));
    await symlink(path.join(home, "missing"), path.join(user, "dangling"));

    const skills = await listSkillLoad(cwd, home);
    expect(skills.map((s) => s.name)).toEqual(["a", "c", "s"]);
    // "a: " and 37 bytes, over 4.
    expect(skills[0]?.tokens).toBe(10);
  });

  it("counts enabled plugins only, at the recorded path", async () => {
    const { cwd, home } = await fixture();
    const at = (name: string) => path.join(home, "elsewhere", name);
    for (const name of ["on", "off", "local-off", "other-project", "not-enabled"]) {
      await put(path.join(at(name), "skills/s/SKILL.md"), skill("s", "text"));
    }
    await put(
      path.join(home, ".claude/settings.json"),
      JSON.stringify({
        enabledPlugins: {
          "on@m": true,
          "off@m": false,
          "local-off@m": true,
          "other-project@m": true,
          "no-record@m": true,
        },
      }),
    );
    await put(
      path.join(cwd, ".claude/settings.json"),
      JSON.stringify({ enabledPlugins: { "local-off@m": false } }),
    );
    await put(
      path.join(home, ".claude/plugins/installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: {
          "on@m": [{ scope: "user", installPath: at("on") }],
          "off@m": [{ scope: "user", installPath: at("off") }],
          "local-off@m": [{ scope: "user", installPath: at("local-off") }],
          "other-project@m": [
            { scope: "project", projectPath: "/other", installPath: at("other-project") },
          ],
          "not-enabled@m": [{ scope: "user", installPath: at("not-enabled") }],
        },
      }),
    );
    expect((await listSkillLoad(cwd, home)).map((s) => [s.name, s.plugin])).toEqual([
      ["on:s", "on"],
    ]);
  });

  it("reads broken settings and records as no plugin", async () => {
    const { cwd, home } = await fixture();
    await put(path.join(home, ".claude/settings.json"), "{ broken");
    await put(path.join(home, ".claude/plugins/installed_plugins.json"), "[]");
    expect(await listSkillLoad(cwd, home)).toEqual([]);
  });
});

describe("assessSessionLoad", () => {
  const load = (tokens: number, extra: Partial<SkillLoad> = {}): SkillLoad => ({
    name: "big",
    tokens,
    dir: "/home/op/.claude/skills/big",
    plugin: null,
    ...extra,
  });
  const base = { sessionStartTokens: 5_000, hints: true, cwd: "/repo", homeDir: "/home/op" };

  it("is ok below the threshold and warns from it", () => {
    const below = assessSessionLoad({ ...base, skills: [load(SESSION_LOAD_WARN_TOKENS - 5_001)] });
    expect(below).toMatchObject({ label: "session load (approx.)", severity: "ok", fix: null });
    expect(below.detail).toBe(
      "~14,999 tokens per request: SessionStart ~5,000, skills ~9,999 (top: big ~9,999)",
    );
    const at = assessSessionLoad({ ...base, skills: [load(SESSION_LOAD_WARN_TOKENS - 5_000)] });
    expect(at.severity).toBe("warning");
    expect(at.fix).toContain("move ~/.claude/skills/big out of the skills folder");
  });

  it("names the plugin commands for a plugin skill, and no fix with usageHints off", () => {
    const skills = [load(20_000, { name: "p:big", plugin: "p" })];
    const on = assessSessionLoad({ ...base, skills });
    expect(on.fix).toContain("claude plugin disable p");
    expect(on.fix).toContain("claude plugin details p");
    const off = assessSessionLoad({ ...base, skills, hints: false });
    expect(off).toEqual({ ...on, fix: null });
  });
});

describe("runSessionLoadCheck", () => {
  it("reads usageHints and writes nothing", async () => {
    const { cwd, home } = await fixture();
    // Past the threshold with capped descriptions: 45 skills of about 385 tokens.
    for (let i = 0; i < 45; i++) {
      await put(path.join(cwd, `.claude/skills/s${i}/SKILL.md`), skill(`s${i}`, "d".repeat(2_000)));
    }
    await put(path.join(cwd, ".cursor/HANDOFF.md"), "# Handoff\n\n- **Plan:** `p.plan.md`\n");
    const config = path.join(cwd, ".cursor/context/config.json");
    await put(config, JSON.stringify({ updateCheck: { enabled: true } }));
    const before = (await readdir(cwd, { recursive: true })).sort();

    const on = await runSessionLoadCheck(cwd, home);
    expect(on.severity).toBe("warning");
    expect(on.fix).toContain("move .claude/skills/s0 out");
    expect((await readdir(cwd, { recursive: true })).sort()).toEqual(before);

    await writeFile(config, JSON.stringify({ usageHints: false }));
    // The estimate drops too: the fresh-session line leaves the session start.
    expect(await runSessionLoadCheck(cwd, home)).toMatchObject({ severity: "warning", fix: null });
  });

  it("filesOnly starts no process and asks no network", async () => {
    const { cwd } = await fixture();
    await put(path.join(cwd, ".cursor/agent-kit.json"), '{"schemaVersion":1}\n');
    await put(
      path.join(cwd, ".cursor/context/config.json"),
      JSON.stringify({ updateCheck: { enabled: true }, cursorUpdateCheck: { enabled: true } }),
    );
    const spawnFn = vi.fn();
    const liveRoster = vi.fn();
    const git = vi.fn();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { additional_context } = await buildSessionStartAdditionalContext(
      cwd,
      {},
      { filesOnly: true, spawnFn: spawnFn as never, liveRoster, git: git as never },
    );
    expect(additional_context).toContain("HANDOFF.md");
    for (const fn of [spawnFn, liveRoster, git, fetchSpy]) expect(fn).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("is a row of doctor", async () => {
    const { cwd, home } = await fixture();
    const result = await runDoctor(cwd, {
      installHealth: { env: { PATH: "" }, platform: "linux", homeDir: home },
    });
    expect(result.install.checks.at(-1)).toMatchObject({ id: "session-load", severity: "ok" });
  });
});
