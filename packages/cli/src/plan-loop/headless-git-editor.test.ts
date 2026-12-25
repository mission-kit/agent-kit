import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import { cursorAgentBackend } from "./backends.js";

// The editor sleeps longer than the test may take, so opening it fails the
// test, and it still ends on its own.
const EDITOR_SLEEP_S = 30;
const TEST_TIMEOUT_MS = 20_000;

async function script(file: string, body: string): Promise<void> {
  await writeFile(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
}

/**
 * A real `cursor-agent` run (the backend that passes no env of its own) whose
 * agent is a shell script on PATH that continues a conflicted rebase.
 */
describe.skipIf(process.platform === "win32")("git editor in a headless agent", () => {
  let repo: string;
  let marker: string;
  let logPath: string;
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();

  beforeEach(async () => {
    const root = await makeTempDir("agent-kit-git-editor-");
    repo = path.join(root, "repo");
    marker = path.join(root, "editor-opened");
    logPath = path.join(root, "tick.log");
    const bin = path.join(root, "bin");
    await mkdir(repo);
    await mkdir(bin);

    // No host git state: a hook's GIT_DIR, the user's config, or an editor
    // the surrounding shell already set.
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("GIT_")) vi.stubEnv(key, undefined);
    }
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    for (const who of ["AUTHOR", "COMMITTER"]) {
      vi.stubEnv(`GIT_${who}_NAME`, "Git Editor Test");
      vi.stubEnv(`GIT_${who}_EMAIL`, "git-editor-test@example.com");
    }
    const editor = path.join(root, "blocking-editor");
    await script(editor, `: > '${marker}'\nexec sleep ${EDITOR_SLEEP_S}`);
    vi.stubEnv("EDITOR", editor);
    vi.stubEnv("VISUAL", editor);
    await script(
      path.join(bin, "cursor-agent"),
      `cd '${repo}' && echo resolved > file.txt && git add file.txt && exec git rebase --continue`,
    );
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);

    git("init", "-q", "-b", "main");
    const commit = async (text: string, message: string) => {
      await writeFile(path.join(repo, "file.txt"), `${text}\n`);
      git("add", "file.txt");
      git("commit", "-q", "-m", message);
    };
    await commit("base", "base");
    git("checkout", "-q", "-b", "topic");
    await commit("topic", "topic change");
    git("checkout", "-q", "main");
    await commit("main", "main change");
    git("checkout", "-q", "topic");
    expect(spawnSync("git", ["rebase", "main"], { cwd: repo }).status).not.toBe(0);
    expect(existsSync(path.join(repo, ".git", "rebase-merge"))).toBe(true);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const tick = () =>
    cursorAgentBackend.run({
      workspace: repo,
      prompt: "/run-plan",
      logPath,
      render: { feed: () => {}, end: () => {} },
    });

  it(
    "finishes `git rebase --continue` after a conflict when EDITOR blocks",
    async () => {
      const result = await tick();
      expect(result.exitCode, await readFile(logPath, "utf8")).toBe(0);
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(path.join(repo, ".git", "rebase-merge"))).toBe(false);
      expect(git("log", "--format=%s")).toBe("topic change\nmain change\nbase");
      expect(git("show", "HEAD:file.txt")).toBe("resolved");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "runs the GIT_EDITOR the operator set",
    async () => {
      const own = path.join(path.dirname(repo), "own-editor");
      await script(own, `echo 'edited by the operator' > "$1"`);
      vi.stubEnv("GIT_EDITOR", own);
      const result = await tick();
      expect(result.exitCode, await readFile(logPath, "utf8")).toBe(0);
      expect(git("log", "-1", "--format=%s")).toBe("edited by the operator");
    },
    TEST_TIMEOUT_MS,
  );
});
