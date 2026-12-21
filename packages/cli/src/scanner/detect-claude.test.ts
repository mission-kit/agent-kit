import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import { detectClaudeCode, resolveClaudeSurface } from "./detect-claude.js";

const NO_CLAUDE = { env: { PATH: "" }, platform: "linux" as const };

async function put(root: string, rel: string, content = "x\n"): Promise<void> {
  await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await writeFile(path.join(root, rel), content, "utf8");
}

async function binDir(dirRel = "bin"): Promise<string> {
  const dir = path.join(await makeTempDir("ak-detect-claude-bin-"), dirRel);
  await put(dir, "claude", "#!/bin/sh\n");
  await chmod(path.join(dir, "claude"), 0o755);
  return dir;
}

describe("detectClaudeCode", () => {
  let root: string;
  beforeEach(async () => {
    root = await makeTempDir("ak-detect-claude-");
  });

  it("finds nothing in a repository without Claude Code", async () => {
    await put(root, ".cursor/rules/mine.mdc");
    expect(await detectClaudeCode(root, NO_CLAUDE)).toBeNull();
  });

  it("does not count what every install writes", async () => {
    await put(root, ".claude/commands/agent-kit.md");
    await put(root, ".claude/.DS_Store");
    await put(root, "CLAUDE.md");
    expect(await detectClaudeCode(root, NO_CLAUDE)).toBeNull();
  });

  it.each([
    [".claude/settings.json", ".claude/settings.json"],
    [".claude/settings.local.json", ".claude/settings.local.json"],
    [".claude/agents/mine.md", ".claude/agents"],
    [".claude/commands/mine.md", ".claude/commands/mine.md"],
  ])("counts %s as use", async (file, entry) => {
    await put(root, ".claude/commands/agent-kit.md");
    await put(root, file);
    expect(await detectClaudeCode(root, NO_CLAUDE)).toEqual({ kind: "project", entry });
  });

  it.skipIf(process.platform === "win32")("finds claude on PATH", async () => {
    const env = { PATH: await binDir() };
    expect(await detectClaudeCode(root, { env, platform: "linux" })).toEqual({ kind: "path" });
  });

  it.skipIf(process.platform === "win32")("ignores a claude inside the npx cache", async () => {
    const env = { PATH: await binDir("_npx/abc/node_modules/.bin") };
    expect(await detectClaudeCode(root, { env, platform: "linux" })).toBeNull();
  });
});

describe("resolveClaudeSurface", () => {
  it("writes the set and names the signal when Claude Code is detected", async () => {
    const root = await makeTempDir("ak-claude-surface-");
    await put(root, ".claude/settings.local.json", "{}\n");
    const decision = await resolveClaudeSurface(root, undefined, NO_CLAUDE);
    expect(decision.enabled).toBe(true);
    expect(decision.notice).toContain("found .claude/settings.local.json");
    expect(decision.notice).toContain("--no-claude");
  });

  it("stays silent and off for a Cursor-only repository", async () => {
    const root = await makeTempDir("ak-claude-surface-");
    expect(await resolveClaudeSurface(root, undefined, NO_CLAUDE)).toEqual({ enabled: false });
  });

  it("lets the flags win over detection, without a notice", async () => {
    const root = await makeTempDir("ak-claude-surface-");
    expect(await resolveClaudeSurface(root, true, NO_CLAUDE)).toEqual({ enabled: true });
    await put(root, ".claude/settings.json", "{}\n");
    expect(await resolveClaudeSurface(root, false, NO_CLAUDE)).toEqual({ enabled: false });
  });

  it("leaves protected settings alone unless the kit's own ledger is there", async () => {
    const root = await makeTempDir("ak-claude-surface-");
    await put(root, ".claude/settings.json", "{}\n");
    const options = { ...NO_CLAUDE, protectedGlobs: [".claude/**"] };
    const decision = await resolveClaudeSurface(root, undefined, options);
    expect(decision.enabled).toBe(false);
    expect(decision.notice).toContain("is protected in .cursor/agent-kit.json");
    await put(root, ".cursor/agent-kit.claude-settings.json", "{}\n");
    expect((await resolveClaudeSurface(root, undefined, options)).enabled).toBe(true);
  });

  it.skipIf(process.platform === "win32").each([
    [".claude", ".claude/settings.json"],
    [".claude/commands/run-plan.md", ".claude/commands/run-plan.md"],
  ])("does not write through a symlinked %s that leaves the project", async (link, named) => {
    const root = await makeTempDir("ak-claude-surface-");
    const outside = await makeTempDir("ak-claude-outside-");
    await put(outside, "settings.json", "{}\n");
    await mkdir(path.dirname(path.join(root, link)), { recursive: true });
    const target = link === ".claude" ? outside : path.join(outside, "settings.json");
    await symlink(target, path.join(root, link));
    const decision = await resolveClaudeSurface(root, undefined, NO_CLAUDE);
    expect(decision).toMatchObject({ enabled: false, blocked: true });
    expect(decision.notice).toContain(named);
    expect((await resolveClaudeSurface(root, true, NO_CLAUDE)).enabled).toBe(true);
  });
});
