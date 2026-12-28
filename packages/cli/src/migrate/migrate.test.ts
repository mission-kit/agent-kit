import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import { mapPathsInText } from "./mapping.js";
import { findMentions } from "./mentions.js";
import { JOURNAL_REL, migrateRepository, rollbackMigration } from "./migrate.js";
import { hashFile, listFiles, planMigration } from "./plan.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const POINTER = "Read `.cursor/commands/run-plan.md` now.\n";
const EDITED_POINTER = "Mine. Read `.cursor/commands/handoff.md` now.\n";
const HOOK = 'command . "${CLAUDE_PROJECT_DIR}/.cursor/hooks/agent/resolve-agent-kit.sh"';
const USER_ROW = "Read(.cursor/plans/**)";
const KIT_ROW = "Edit(.cursor/hooks/**)";

const FILES: Record<string, string> = {
  ".gitignore": ".cursor/HANDOFF.md\n.cursor/loop-logs/\n.cursor/context/claims/\n",
  "AGENTS.md": "Use `.cursor/project-context.md`. My home has ~/.cursor/plans/x.\n",
  ".claude/commands/run-plan.md": POINTER,
  ".claude/commands/handoff.md": EDITED_POINTER,
  ".claude/commands/deploy.md": "See .cursor/commands/deploy.md and .cursor/plans/a.plan.md\n",
  ".claude/settings.json": JSON.stringify(
    { hooks: { SessionStart: [{ command: HOOK }] }, permissions: { deny: [KIT_ROW, USER_ROW] } },
    null,
    2,
  ),
  ".cursor/agent-kit.json": JSON.stringify({
    schemaVersion: 1,
    version: "6.38.1",
    protected: [
      ".cursor/HANDOFF.md",
      ".cursor/plans/**",
      ".cursor/context/config.json",
      "CLAUDE.md",
    ],
    overrides: [{ path: ".cursor/commands/run-plan.md", replaces: ".cursor/commands/x.md" }],
    personalization: { resultPath: ".cursor/context/personalization.json" },
  }),
  ".cursor/agent-kit.managed-hashes.json": JSON.stringify({
    schemaVersion: 1,
    hashes: {
      ".cursor/commands/run-plan.md": sha("run\n"),
      ".claude/commands/run-plan.md": sha(POINTER),
      ".claude/commands/handoff.md": sha("what the kit wrote"),
    },
  }),
  ".cursor/agent-kit.claude-settings.json": JSON.stringify({
    schemaVersion: 1,
    denyRowsWritten: [KIT_ROW],
    hookEntriesWritten: [],
  }),
  ".cursor/HANDOFF.md": "# HANDOFF\n\n- **Plan:** `.cursor/plans/a.plan.md`\n- line\n",
  ".cursor/plans/a.plan.md": "plan a names .cursor/plans/b.plan.md\n",
  ".cursor/plans/archive/old.plan.md": "old\n",
  ".cursor/memory/_index.md": "index\n",
  ".cursor/memory/decisions/adr one.md": "adr\n",
  ".cursor/context/config.json": "{}\n",
  ".cursor/context/notes.md": "project notes\n",
  ".cursor/context/templates/handoff.md": "template\n",
  ".cursor/context/archive/a.md": "archived\n",
  ".cursor/context/claims/x": "claim state\n",
  ".cursor/loop-logs/tick.log": "log\n",
  ".cursor/commands/run-plan.md": "run\n",
  ".cursor/commands/deploy.md": "my command\n",
  ".cursor/commands/private.md": "nobody points here\n",
  ".cursor/rules/kit.mdc": "kit rule\n",
  ".cursor/rules/mine.mdc": "my rule\n",
  ".cursor/skills/domain/billing/SKILL.md": "billing\n",
  ".cursor/hooks/agent/resolve-agent-kit.sh": "#!/bin/sh\n",
  ".cursor/hooks.json":
    '{"hooks":{"x":[{"command":"sh .cursor/hooks/agent/resolve-agent-kit.sh"}]}}\n',
  ".cursor/mcp.json": "{}\n",
};
const KIT_FILES = new Set([
  ".cursor/commands/run-plan.md",
  ".cursor/rules/kit.mdc",
  ".cursor/hooks/agent/resolve-agent-kit.sh",
]);

const git = (root: string, ...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" });

async function put(root: string, rel: string, text: string): Promise<void> {
  await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await writeFile(path.join(root, rel), text);
}

const read = (root: string, rel: string) => readFile(path.join(root, rel), "utf8");

async function repository(track = true): Promise<string> {
  const root = await makeTempDir("ak-migrate-");
  for (const [rel, text] of Object.entries(FILES)) await put(root, rel, text);
  await chmod(path.join(root, ".cursor/hooks/agent/resolve-agent-kit.sh"), 0o755);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "t");
  if (track) {
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "x");
  }
  return root;
}

/** Path to content hash and mode of every file, without the copies. */
async function tree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const top of [".cursor", ".missionkit", ".claude", ".gitignore", "AGENTS.md"]) {
    for (const rel of await listFiles(root, top)) {
      if (rel.includes("/backups/migration-")) continue;
      const abs = path.join(root, rel);
      out[rel] = `${(await lstat(abs)).mode.toString(8)} ${await hashFile(abs)}`;
    }
  }
  return out;
}

const migrate = (root: string, onStep?: (step: string) => void) =>
  migrateRepository(root, { kitFiles: KIT_FILES, stamp: "t", onStep });

describe("migrateRepository", () => {
  it("changes only the paths in a file that is not UTF-8", async () => {
    const root = await repository();
    const text = (folder: string) => Buffer.from(`Instru\xe7\xf5es: ${folder}/plans/\n`, "latin1");
    await writeFile(path.join(root, "AGENTS.md"), text(".cursor"));
    await migrate(root);
    expect((await readFile(path.join(root, "AGENTS.md"))).equals(text(".missionkit"))).toBe(true);
    await rollbackMigration(root);
    expect((await readFile(path.join(root, "AGENTS.md"))).equals(text(".cursor"))).toBe(true);
  });

  it("moves every plan, memory and HANDOFF line, and leaves the user's own files", async () => {
    const root = await repository();
    const before = await tree(root);
    const result = await migrate(root);

    const same: Record<string, string> = {
      ".cursor/plans/a.plan.md": ".missionkit/plans/a.plan.md",
      ".cursor/plans/archive/old.plan.md": ".missionkit/plans/archive/old.plan.md",
      ".cursor/memory/_index.md": ".missionkit/memory/_index.md",
      ".cursor/memory/decisions/adr one.md": ".missionkit/memory/decisions/adr one.md",
      ".cursor/context/config.json": ".missionkit/config.json",
      ".cursor/context/notes.md": ".missionkit/context/notes.md",
      ".cursor/context/templates/handoff.md": ".missionkit/templates/handoff.md",
      ".cursor/context/archive/a.md": ".missionkit/local/archive/a.md",
      ".cursor/context/claims/x": ".missionkit/local/claims/x",
      ".cursor/loop-logs/tick.log": ".missionkit/local/loop-logs/tick.log",
      ".cursor/commands/run-plan.md": ".missionkit/commands/run-plan.md",
      ".cursor/commands/deploy.md": ".missionkit/commands/deploy.md",
      ".cursor/rules/kit.mdc": ".missionkit/rules/kit.mdc",
      ".cursor/skills/domain/billing/SKILL.md": ".missionkit/skills/domain/billing/SKILL.md",
      ".cursor/hooks/agent/resolve-agent-kit.sh": ".missionkit/hooks/agent/resolve-agent-kit.sh",
    };
    const after = await tree(root);
    for (const [from, to] of Object.entries(same)) {
      expect(after[to], to).toBe(before[from]);
      expect(after[from], from).toBeUndefined();
    }
    expect(result.stays).toEqual([
      ".cursor/commands/private.md",
      ".cursor/hooks.json",
      ".cursor/mcp.json",
      ".cursor/rules/mine.mdc",
    ]);
    expect(Object.keys(after).filter((rel) => rel.startsWith(".cursor/"))).toEqual(result.stays);
    expect(await read(root, ".missionkit/HANDOFF.md")).toBe(
      "# HANDOFF\n\n- **Plan:** `.missionkit/plans/a.plan.md`\n- line\n",
    );
  });

  it("points the manifest, the ledgers, the hooks and the kit's pointers at the new folder", async () => {
    const root = await repository();
    await migrate(root);
    const manifest = JSON.parse(await read(root, ".missionkit/manifest.json"));
    expect(manifest.protected).toEqual([
      ".missionkit/HANDOFF.md",
      ".missionkit/plans/**",
      ".missionkit/config.json",
      "CLAUDE.md",
    ]);
    expect(manifest.overrides[0].path).toBe(".missionkit/commands/run-plan.md");

    const settings = JSON.parse(await read(root, ".claude/settings.json"));
    expect(settings.hooks.SessionStart[0].command).toBe(HOOK.replace(".cursor", ".missionkit"));
    // A row the user wrote is not the kit's to change.
    expect(settings.permissions.deny).toEqual(["Edit(.missionkit/hooks/**)", USER_ROW]);
    expect(await read(root, ".cursor/hooks.json")).toContain("sh .missionkit/hooks/agent/");

    const pointer = await read(root, ".claude/commands/run-plan.md");
    expect(pointer).toBe(POINTER.replace(".cursor", ".missionkit"));
    expect(await read(root, ".claude/commands/deploy.md")).toBe(
      FILES[".claude/commands/deploy.md"],
    );
    expect(await read(root, "AGENTS.md")).toBe(
      "Use `.missionkit/project-context.md`. My home has ~/.cursor/plans/x.\n",
    );
    const { hashes } = JSON.parse(await read(root, ".missionkit/managed-hashes.json"));
    expect(hashes[".claude/commands/run-plan.md"]).toBe(sha(pointer));
    expect(hashes[".claude/commands/handoff.md"]).toBe(sha("what the kit wrote"));
    expect(hashes[".missionkit/commands/run-plan.md"]).toBe(sha("run\n"));
  });

  it("keeps Git history, staged and unstaged edits, and what was ignored", async () => {
    const root = await repository();
    await put(root, ".cursor/plans/a.plan.md", "staged\n");
    git(root, "add", ".cursor/plans/a.plan.md");
    await put(root, ".cursor/plans/a.plan.md", "unstaged\n");
    await put(root, ".cursor/plans/new.plan.md", "untracked\n");
    await migrate(root);

    expect(git(root, "show", ":.missionkit/plans/a.plan.md")).toBe("staged\n");
    expect(await read(root, ".missionkit/plans/a.plan.md")).toBe("unstaged\n");
    expect(git(root, "ls-files", ".missionkit/plans")).not.toContain("new.plan.md");
    const ignored = (rel: string) =>
      spawnSync("git", ["check-ignore", "-q", rel], { cwd: root }).status === 0;
    expect(ignored(".missionkit/HANDOFF.md")).toBe(true);
    expect(ignored(".missionkit/local/claims/x")).toBe(true);
    expect(ignored(".missionkit/plans/new.plan.md")).toBe(false);
    git(root, "add", "-A");
    const moved = git(root, "diff", "--cached", "--name-status", "-M", "HEAD").split("\n");
    // Git shows no rename for a small file whose text changed: these four, and only these.
    expect(moved.filter((line) => line.startsWith("D"))).toEqual([
      "D\t.cursor/agent-kit.claude-settings.json",
      "D\t.cursor/agent-kit.json",
      "D\t.cursor/agent-kit.managed-hashes.json",
      "D\t.cursor/plans/a.plan.md",
    ]);
    expect(moved).toContain(
      "R100\t.cursor/memory/decisions/adr one.md\t.missionkit/memory/decisions/adr one.md",
    );
  });

  it("ignores the whole folder when the whole old one was ignored", async () => {
    const root = await repository(false);
    await put(root, ".gitignore", ".cursor/\n");
    await migrate(root);
    expect(git(root, "status", "--porcelain", "-uall")).not.toContain(".missionkit");
  });

  it("works without Git", async () => {
    const root = await repository(false);
    await rm(path.join(root, ".git"), { recursive: true });
    await migrate(root);
    expect(await read(root, ".missionkit/plans/archive/old.plan.md")).toBe("old\n");
  });
});

describe("an interrupted migration", () => {
  /** Stop at the n-th step and return its name; null when the run has fewer steps. */
  async function stopAt(root: string, n: number): Promise<string | null> {
    let seen = 0;
    let name: string | null = null;
    try {
      await migrate(root, (step) => {
        seen += 1;
        if (seen !== n) return;
        name = step;
        throw new Error("stopped");
      });
    } catch (err) {
      if (!(err as Error).message.startsWith("stopped")) throw err;
    }
    return name;
  }

  it("ends the same when it runs again, and rolls back to the start, from every step", async () => {
    const model = await repository();
    const original = await tree(model);
    const originalIndex = git(model, "ls-files", "-s");
    await migrate(model);
    const complete = await tree(model);
    const completeIndex = git(model, "ls-files", "-s");

    let stops = 0;
    for (let n = 1; ; n += 1) {
      const again = await repository();
      const step = await stopAt(again, n);
      if (!step) break;
      stops += 1;
      if (step === "done") await expect(migrate(again)).rejects.toThrow("on the 7 layout already");
      else await migrate(again);
      expect(await tree(again), `resume after ${step} ${n}`).toEqual(complete);
      expect(git(again, "ls-files", "-s"), `index after ${step} ${n}`).toBe(completeIndex);

      if (step === "backup") continue; // No journal yet, and nothing moved.
      const back = await repository();
      await stopAt(back, n);
      await rollbackMigration(back);
      expect(await tree(back), `rollback after ${step} ${n}`).toEqual(original);
      expect(git(back, "ls-files", "-s"), `index rolled back after ${n}`).toBe(originalIndex);
    }
    expect(stops).toBeGreaterThan(20);
  }, 60_000);

  it("rolls back a finished one and keeps the work done since", async () => {
    const root = await repository();
    const original = await tree(root);
    await migrate(root);
    await put(root, ".missionkit/plans/a.plan.md", "later work\n");
    await put(root, ".missionkit/plans/later.plan.md", "new plan\n");
    await put(root, ".missionkit/HANDOFF.md", "- **Plan:** `.missionkit/plans/later.plan.md`\n");
    await put(root, ".missionkit/commands/run-plan.md", "the kit's 7.0 text\n");
    await put(root, ".cursor/plans/archive/old.plan.md", "written by a 6.x tool\n");
    const result = await rollbackMigration(root);

    expect(await read(root, ".cursor/plans/a.plan.md")).toBe("later work\n");
    expect(await read(root, ".cursor/plans/later.plan.md")).toBe("new plan\n");
    expect(await read(root, ".cursor/HANDOFF.md")).toBe(
      "- **Plan:** `.cursor/plans/later.plan.md`\n",
    );
    expect(await read(root, `${result?.backup}/replaced/.missionkit/commands/run-plan.md`)).toBe(
      "the kit's 7.0 text\n",
    );
    expect(await read(root, `${result?.backup}/replaced/.cursor/plans/archive/old.plan.md`)).toBe(
      "written by a 6.x tool\n",
    );
    const after = await tree(root);
    for (const rel of [
      ".cursor/plans/a.plan.md",
      ".cursor/HANDOFF.md",
      ".cursor/plans/later.plan.md",
    ]) {
      delete after[rel];
      delete original[rel];
    }
    expect(after).toEqual(original);
    expect(await rollbackMigration(root)).toBeNull();
  });
});

describe("what a move must not lose or expose", () => {
  const untracked = (root: string) => git(root, "status", "--porcelain", "-uall");

  it("keeps a file ignored that only a rule in the old folder or the clone ignored", async () => {
    const root = await repository();
    await put(root, ".cursor/.gitignore", "memory/hidden*.md\n");
    await put(root, ".git/info/exclude", "token*\n");
    const names = ["memory/hidden [1].md", "memory/hidden\\x.md", "context/token a.md "];
    for (const name of names) await put(root, `.cursor/${name}`, "secret\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "rule");
    await migrate(root);
    expect(await read(root, ".missionkit/memory/hidden [1].md")).toBe("secret\n");
    git(root, "add", "-A");
    expect(git(root, "ls-files", "-z")).not.toMatch(/hidden|token/);
  });

  it("keeps the flags of the index, and a tab in a name does not touch another file", async () => {
    const root = await repository();
    await put(root, ".cursor/plans/a\tb.md", "tab\n");
    await put(root, ".cursor/plans/a", "plain\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "tab");
    git(root, "update-index", "--skip-worktree", ".cursor/context/config.json");
    git(root, "update-index", "--assume-unchanged", ".cursor/context/notes.md");
    await put(root, ".cursor/context/config.json", '{"token":"local"}\n');
    const index = git(root, "ls-files", "-s", "-v", "-z");

    await migrate(root);
    expect(git(root, "show", ":.missionkit/plans/a")).toBe("plain\n");
    expect(git(root, "ls-files", "-v", ".missionkit/config.json")).toMatch(/^S /);
    expect(git(root, "ls-files", "-v", "-z", ".missionkit")).toMatch(/\0h [^\0]*notes\.md/);
    expect(git(root, "diff")).not.toContain("token");
    await rollbackMigration(root);
    expect(git(root, "ls-files", "-s", "-v", "-z")).toBe(index);
  });

  it("keeps every copy ignored after a run that was killed before its journal", async () => {
    const root = await repository();
    await put(root, ".claude/settings.json", '{"env":{"T":"secret"}}\n');
    await put(root, ".git/info/exclude", ".cursor/memory/mine.md\n");
    await put(root, ".gitignore", `${FILES[".gitignore"]}.cursor/memory/secret-*.md\n`);
    for (const name of ["mine", "secret-a"]) await put(root, `.cursor/memory/${name}.md`, "x");
    const before = untracked(root);
    const stop = (step: string) => {
      if (step === "backup") throw new Error("killed");
    };
    await expect(
      migrateRepository(root, { kitFiles: KIT_FILES, stamp: "first", onStep: stop }),
    ).rejects.toThrow("killed");
    await migrate(root);
    expect(untracked(root)).not.toMatch(/mine\.md|secret-a/);
    await rollbackMigration(root);
    expect(untracked(root)).toBe(before);
  });

  it("gives a temporary file the mode of its original, and removes one that a kill left", async () => {
    const root = await repository();
    const stop = (step: string) => {
      if (step === "index") throw new Error("killed");
    };
    await expect(migrate(root, stop)).rejects.toThrow("--undo-move");
    const { pid } = spawnSync("true");
    await put(root, `.claude/settings.json.${pid}.tmp`, "secret");
    await put(root, ".claude/settings.json.mine.tmp", "not ours");
    await migrate(root);
    await expect(lstat(path.join(root, `.claude/settings.json.${pid}.tmp`))).rejects.toThrow();
    expect(await read(root, ".claude/settings.json.mine.tmp")).toBe("not ours");
  });

  it("undo sets aside a file written at the old path since, and names it", async () => {
    const root = await repository();
    await migrate(root);
    await put(root, ".cursor/commands/deploy.md", "written after the move\n");
    const result = await rollbackMigration(root);
    expect(await read(root, ".cursor/commands/deploy.md")).toBe("my command\n");
    expect(result?.replaced).toContain(".cursor/commands/deploy.md");
    expect(await read(root, `${result?.backup}/replaced/.cursor/commands/deploy.md`)).toBe(
      "written after the move\n",
    );
  });

  it("moves in a sparse checkout that holds both folders, and Git keeps the files", async () => {
    const root = await repository();
    git(root, "sparse-checkout", "set", ".claude", ".cursor", ".missionkit");
    await migrate(root);
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "move");
    git(root, "checkout", "-q", "-b", "other");
    expect(await read(root, ".missionkit/plans/a.plan.md")).toContain("plan a");
    git(root, "update-index", "--skip-worktree", ".missionkit/plans/a.plan.md");
    await rm(path.join(root, ".missionkit/plans/a.plan.md"));
    await expect(rollbackMigration(root)).rejects.toThrow("Nothing was undone");
  });

  it("writes few ignore lines, and no private name in a file that is committed", async () => {
    const root = await repository();
    await put(root, ".gitignore", "node_modules/\n.cursor/memory/drafts/\n");
    await put(root, ".git/info/exclude", "# mine\n.cursor/memory/client.md");
    await put(root, ".cursor/skills/domain/billing/node_modules/a.js", "a");
    for (const name of ["a", "b", "c"]) await put(root, `.cursor/memory/drafts/${name}.md`, name);
    await put(root, ".cursor/memory/client.md", "private");
    const before = git(root, "status", "--porcelain", "-uall");
    await migrate(root);
    const lines = (await read(root, ".missionkit/.gitignore")).trim().split("\n");
    expect(lines).toEqual(["/local/", "/memory/drafts/"]);
    expect(await read(root, ".git/info/exclude")).toBe(
      "# mine\n.cursor/memory/client.md\n/.missionkit/memory/client.md\n",
    );
    const after = git(root, "status", "--porcelain", "-uall");
    expect(after).not.toMatch(/client|drafts|node_modules/);
    await rollbackMigration(root);
    // Another worktree of the clone can need the line, so it stays.
    expect(await read(root, ".git/info/exclude")).toContain("/.missionkit/memory/client.md\n");
    expect(git(root, "status", "--porcelain", "-uall")).toBe(before);
  });

  it("names the settings behind a link, which it does not change", async () => {
    const root = await repository();
    const outside = path.join(await makeTempDir("ak-shared-"), "claude");
    await rename(path.join(root, ".claude"), outside);
    await symlink(outside, path.join(root, ".claude"));
    const result = await migrate(root);
    expect((await findMentions(root, result)).files).toContain(".claude/settings.json");
  });

  it("changes the plan path in HANDOFF when an undo stopped right after its rename", async () => {
    const root = await repository();
    const original = await read(root, ".cursor/HANDOFF.md");
    await migrate(root);
    const done = ".missionkit/local/backups/migration-t/migration.json";
    const journal = JSON.parse(await read(root, done));
    await put(root, JOURNAL_REL, JSON.stringify({ ...journal, undo: true }));
    await mkdir(path.join(root, ".cursor"), { recursive: true });
    await rename(path.join(root, ".missionkit/HANDOFF.md"), path.join(root, ".cursor/HANDOFF.md"));
    await rollbackMigration(root);
    expect(await read(root, ".cursor/HANDOFF.md")).toBe(original);
  });

  it("undo keeps the later text of a command of the user", async () => {
    const root = await repository();
    await migrate(root);
    await put(root, ".missionkit/commands/deploy.md", "better\n");
    await rollbackMigration(root);
    expect(await read(root, ".cursor/commands/deploy.md")).toBe("better\n");
  });

  it("finishes an undo that stopped after it moved the copies", async () => {
    const root = await repository();
    const original = await tree(root);
    await migrate(root);
    const journal = JSON.parse(
      await read(root, ".missionkit/local/backups/migration-t/migration.json"),
    );
    await rollbackMigration(root);
    // The state of a process that ended right after the rename of the backup folder.
    await put(root, JOURNAL_REL, JSON.stringify({ ...journal, undo: true }));
    await put(root, ".missionkit/.gitignore", "/local/\n");
    await expect(migrate(root)).rejects.toThrow("--undo-move");
    expect(await rollbackMigration(root)).not.toBeNull();
    expect(await tree(root)).toEqual(original);
  });

  it("reports a file written to the old folder before the move was finished", async () => {
    const root = await repository();
    await expect(
      migrate(root, (step) => {
        if (step === "index") throw new Error("killed");
      }),
    ).rejects.toThrow("killed");
    await put(root, ".cursor/plans/late.plan.md", "late\n");
    expect((await migrate(root)).late).toEqual([".cursor/plans/late.plan.md"]);
  });

  it("writes nothing through a linked folder that leaves the repository", async () => {
    const root = await repository();
    const outside = path.join(await makeTempDir("ak-shared-"), "claude");
    await rename(path.join(root, ".claude"), outside);
    await symlink(outside, path.join(root, ".claude"));
    await migrate(root);
    expect(await readFile(path.join(outside, "commands/run-plan.md"), "utf8")).toBe(POINTER);
    expect(await readFile(path.join(outside, "settings.json"), "utf8")).toBe(
      FILES[".claude/settings.json"],
    );
  });
});

describe("planMigration blockers", () => {
  const blockersOf = async (change: (root: string) => Promise<unknown>) => {
    const root = await repository();
    await change(root);
    const before = await tree(root);
    const { blockers } = await planMigration(root, KIT_FILES);
    await expect(migrate(root)).rejects.toThrow("Nothing was moved");
    expect(await tree(root)).toEqual(before);
    return blockers.join("\n");
  };

  it("stops on a symlink, an unfinished merge, two manifests and two versions of a file", async () => {
    expect(
      await blockersOf((root) => symlink("../x", path.join(root, ".cursor/memory/link.md"))),
    ).toContain(".cursor/memory/link.md is a symlink");
    expect(
      await blockersOf((root) => writeFile(path.join(root, ".git/MERGE_HEAD"), "x")),
    ).toContain("a merge is not finished");
    expect(await blockersOf((root) => put(root, ".missionkit/manifest.json", "{}"))).toContain(
      "has both layouts",
    );
    expect(await blockersOf((root) => put(root, ".missionkit/HANDOFF.md", "other"))).toContain(
      "both exist with different content",
    );
  });

  it("stops on a linked worktree, a submodule, a sparse checkout and a broken ledger", async () => {
    expect(
      await blockersOf(async (root) => {
        git(root, "worktree", "add", "-q", ".cursor/context/worktrees/w", "-b", "w");
      }),
    ).toContain(".cursor/context/worktrees/w is a linked worktree or a submodule");
    expect(
      await blockersOf(async (root) => {
        const head = git(root, "rev-parse", "HEAD").trim();
        const entry = `160000,${head},.cursor/memory/shared`;
        git(root, "update-index", "--add", "--cacheinfo", entry);
      }),
    ).toContain(".cursor/memory/shared is a linked worktree or a submodule");
    expect(
      await blockersOf(async (root) => {
        git(root, "update-index", "--assume-unchanged", ".cursor/plans/a.plan.md");
        await rm(path.join(root, ".cursor/plans/a.plan.md"));
      }),
    ).toContain("--no-assume-unchanged .cursor/plans/a.plan.md");
    expect(
      await blockersOf(async (root) => {
        git(root, "sparse-checkout", "set", ".claude", ".cursor");
      }),
    ).toContain("git sparse-checkout add .cursor .missionkit");
    expect(
      await blockersOf(async (root) => {
        git(root, "sparse-checkout", "set", ".claude", ".cursor/plans", ".missionkit");
      }),
    ).toMatch(/^the sparse checkout does not hold both folders[^\n]*$/);
    expect(
      await blockersOf((root) =>
        put(root, ".cursor/agent-kit.managed-hashes.json", "<<<<<<< HEAD\n{}\n"),
      ),
    ).toContain("managed-hashes.json is not valid JSON");
  });

  it("names a journal it cannot read", async () => {
    const root = await repository();
    await put(root, JOURNAL_REL, "{");
    await expect(migrate(root)).rejects.toThrow("cannot be read");
  });
});

it("maps the Codex hook path back too", () => {
  const hook = "$AGENT_KIT_CODEX_DIR/.missionkit/hooks/agent/codex.sh";
  expect(mapPathsInText(hook, "old")).toBe("$AGENT_KIT_CODEX_DIR/.cursor/hooks/agent/codex.sh");
});

it("maps kit paths in text both ways, and no path outside the repository", () => {
  const text = [
    HOOK,
    "`.cursor/context/run-plan-all.lock` (.cursor/hooks/**) .cursor/plans/, .cursor/HANDOFF.md.",
    "~/.cursor/plans/x /home/u/.cursor/plans/x ${HOME}/.cursor/plans/x x.cursor/plans/x",
  ].join("\n");
  const mapped = mapPathsInText(text, "new");
  expect(mapped).toBe(
    [
      HOOK.replace(".cursor", ".missionkit"),
      "`.missionkit/local/run-plan-all.lock` (.missionkit/hooks/**) .missionkit/plans/, .missionkit/HANDOFF.md.",
      "~/.cursor/plans/x /home/u/.cursor/plans/x ${HOME}/.cursor/plans/x x.cursor/plans/x",
    ].join("\n"),
  );
  expect(mapPathsInText(mapped, "old")).toBe(text);
});
