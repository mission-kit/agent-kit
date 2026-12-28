/**
 * The whole way: a repository installed by the 6.x code from this checkout, then `update` by
 * the same code with the kit folder at `.missionkit`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { performInstall } from "../commands/install.js";
import { applyKitOwnedIgnores } from "../scanner/safe-fixes.js";
import { importAtKitRoot } from "../test-support/kit-root.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { repositoryHolders } from "./holders.js";
import { hashFile, listFiles } from "./plan.js";
import { layoutState } from "./update-step.js";

const REGISTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const at7 = () =>
  importAtKitRoot(".missionkit", async () => ({
    ...(await import("../commands/update.js")),
    ...(await import("./update-step.js")),
  }));

async function put(root: string, rel: string, text: string): Promise<void> {
  await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await writeFile(path.join(root, rel), text);
}

const read = (root: string, rel: string) => readFile(path.join(root, rel), "utf8");

async function installed(): Promise<string> {
  const root = await makeTempDir("ak-migrate-update-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  await performInstall({ cwd: root, registry: REGISTRY, harnesses: ["claude", "qwen", "codex"] });
  for (let n = 0; n < 5; n += 1) await put(root, `.cursor/plans/p${n}.plan.md`, `plan ${n}\n`);
  await put(root, ".cursor/memory/decisions/a.md", "why\n");
  await put(root, ".cursor/HANDOFF.md", "# HANDOFF\n\n- **Plan:** `.cursor/plans/p1.plan.md`\n");
  await put(root, ".cursor/commands/qa.md", "my own qa\n");
  await put(root, ".cursor/rules/mine.mdc", "my rule\n");
  await put(
    root,
    ".github/workflows/ci.yml",
    "run: sh .cursor/hooks/pre-commit/check-secrets.sh\n",
  );
  await put(root, "docs/mine.md", "my rule is .cursor/rules/mine.mdc\n");
  await put(root, ".git/hooks/pre-commit", 'KIT_DIR=".cursor"\n');
  await applyKitOwnedIgnores(root);
  execFileSync("git", ["add", "-A"], { cwd: root });
  return root;
}

describe("update from 6.x to the 7 layout", { timeout: 60_000 }, () => {
  let out: string[];
  beforeEach(() => {
    out = [];
    const keep = (...args: unknown[]) => void out.push(args.join(" "));
    for (const method of ["log", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation(keep);
    }
  });
  afterEach(() => vi.restoreAllMocks());

  it("moves everything, updates in the new folder, and the guard still runs", async () => {
    const root = await installed();
    const documents = [
      ...(await listFiles(root, ".cursor/plans")),
      ...(await listFiles(root, ".cursor/memory")),
    ];
    const before = await Promise.all(documents.map((rel) => hashFile(path.join(root, rel))));
    const gitignore = await read(root, ".gitignore");
    const { applyUpdateAtRoot } = await at7();
    const confirmMigration = vi.fn(async () => true);
    const result = await applyUpdateAtRoot(root, { registry: REGISTRY, confirmMigration });
    expect(result, out.join("\n")).toMatchObject({ status: "applied" });
    expect(confirmMigration).toHaveBeenCalledTimes(1);

    const moved = documents.map((rel) => rel.replace(".cursor/", ".missionkit/"));
    expect(await Promise.all(moved.map((rel) => hashFile(path.join(root, rel))))).toEqual(before);
    expect(await read(root, ".missionkit/HANDOFF.md")).toContain("`.missionkit/plans/p1.plan.md`");
    expect(await read(root, ".missionkit/commands/qa.md")).toBe("my own qa\n");
    expect(await listFiles(root, ".cursor")).toEqual([
      ".cursor/hooks.json",
      ".cursor/rules/mine.mdc",
    ]);
    // Files of the user are named, not changed.
    const text = out.join("\n");
    expect(text).toContain("Git hook to change by hand: .git/hooks/pre-commit.");
    expect(text).toContain("yours to change: .github/workflows/ci.yml");
    expect(text).not.toContain("docs/mine.md");
    // This update writes the kit's own files again, and the kit's old ignore lines do no harm.
    expect(text).not.toContain("autogit/");
    expect(text).not.toContain(".gitignore");
    expect(await read(root, ".gitignore")).toBe(gitignore);
    expect(await read(root, ".missionkit/.gitignore")).toBe("/local/\n/HANDOFF.md\n");
    const manifest = JSON.parse(await read(root, ".missionkit/manifest.json"));
    expect(manifest.harnesses).toEqual(["claude", "qwen", "codex"]);
    expect(JSON.stringify(manifest)).not.toContain(".cursor/");

    // No file of a coding agent names the old folder any more.
    for (const place of [".claude", ".qwen", ".agents", ".codex", "CLAUDE.md", "AGENTS.md"]) {
      for (const rel of await listFiles(root, place)) {
        // The description is copied from the command file, whose text changes with the switch (4g).
        const text = (await read(root, rel)).replace(/^description: .*$/m, "");
        expect(text, rel).not.toContain(".cursor/");
      }
    }

    const settings = JSON.parse(await read(root, ".claude/settings.json"));
    const guards = settings.hooks.PreToolUse.flatMap(
      (entry: { hooks: Array<{ command: string }> }) => entry.hooks,
    );
    expect(guards).toHaveLength(1);
    const bin = path.join(await makeTempDir("ak-migrate-bin-"), "missionkit");
    await writeFile(
      bin,
      '#!/bin/sh\n# @dadado/agent-kit-cli missionkit\ncat >/dev/null\necho "deny asked by: $*"\n',
      { mode: 0o755 },
    );
    const guard = spawnSync("/bin/sh", ["-c", guards[0].command], {
      cwd: root,
      input: JSON.stringify({ tool_input: { command: "git push origin main" } }),
      env: { PATH: "/usr/bin:/bin", CLAUDE_PROJECT_DIR: root, MISSIONKIT_HOOK_BIN: bin },
      encoding: "utf8",
    });
    // The answer of the CLI reaches Claude Code as it is; what it denies has its own tests.
    expect(guard.stdout.trim()).toBe("deny asked by: guard shell --format claude");

    const again = await applyUpdateAtRoot(root, { registry: REGISTRY, confirmMigration });
    expect(again).toMatchObject({ status: "applied", stats: { written: [] } });
    expect(confirmMigration).toHaveBeenCalledTimes(1);
  });

  it("names an ignore line of the user, and a kit file the project protects", async () => {
    const root = await installed();
    await put(root, ".gitignore", `${await read(root, ".gitignore")}.cursor/plans/private/\n`);
    const manifest = JSON.parse(await read(root, ".cursor/agent-kit.json"));
    manifest.protected = [...(manifest.protected ?? []), "autogit/gitupdate.md"];
    await put(root, ".cursor/agent-kit.json", JSON.stringify(manifest));
    const { applyUpdateAtRoot } = await at7();
    await applyUpdateAtRoot(root, { registry: REGISTRY });
    const named = out.find((line) => line.includes("yours to change:")) ?? "";
    expect(named).toContain(".gitignore");
    expect(named).toContain("autogit/gitupdate.md");
    expect(named).not.toContain("autogit/plan-routine.md");
  });

  it("goes back with --undo-move, and only a 7 CLI has that flag", async () => {
    const root = await installed();
    const before = await listFiles(root, ".cursor");
    const { applyUpdateAtRoot, undoMove, updateCommand } = await at7();
    const nobody = async () => [];
    expect(await undoMove(root, nobody)).toBe(false);
    await applyUpdateAtRoot(root, { registry: REGISTRY });
    expect(await undoMove(root, async () => ["a session"])).toBe(false);
    expect(await undoMove(root, nobody), out.slice(-6).join("\n")).toBe(true);
    const after = await listFiles(root, ".cursor");
    expect(after.filter((rel) => !rel.includes("/backups/"))).toEqual(before);
    expect(await listFiles(root, ".missionkit")).toEqual([]);
    expect(updateCommand.args).toHaveProperty("undo-move");
    expect((await import("../commands/update.js")).updateCommand.args).not.toHaveProperty(
      "undo-move",
    );
  });

  it("writes nothing on a no, or while someone else works there", async () => {
    const root = await installed();
    const before = await listFiles(root, ".");
    const { applyUpdateAtRoot, layoutState: stateAt7, migrateBeforeUpdate } = await at7();
    const no = await applyUpdateAtRoot(root, {
      registry: REGISTRY,
      confirmMigration: async () => false,
    });
    expect(no).toMatchObject({ status: "refused" });
    const state = await stateAt7(root);
    if (state.kind !== "pending") throw new Error(state.kind);
    const held = await migrateBeforeUpdate(root, state, {
      kitTargets: [],
      holders: async () => ["the run queue is held by dispatcher pid 1"],
    });
    expect(held).toMatchObject({ refused: expect.stringContaining("the run queue is held") });
    expect(await listFiles(root, ".")).toEqual(before);
  });

  it("never applies to a CLI whose folder is .cursor", async () => {
    expect(await layoutState(await installed())).toEqual({ kind: "none" });
  });
});

it("names other sessions and claims, but not the caller", async () => {
  const root = await makeTempDir("ak-migrate-holders-");
  const row = { role: "claude chat", pid: 7, self: false, leaseHolder: false, worktree: null };
  const roster = async () => ({ rows: [row, { ...row, pid: 8, self: true }] as never[] });
  expect(await repositoryHolders(root, { roster })).toEqual([
    "another agent session is open here (claude chat, pid 7)",
  ]);
  await put(root, ".cursor/context/run-plan-all.lock", "{}");
  expect(await repositoryHolders(root, { roster: async () => ({ rows: [] }) })).toEqual([]);
});
