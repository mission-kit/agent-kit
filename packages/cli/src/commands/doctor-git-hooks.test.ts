import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import { offerGitHooksInstall } from "./doctor.js";

const roots: string[] = [];

async function repoWithDrift(): Promise<string> {
  const root = await makeTempDir("ak-doctor-hooks-");
  roots.push(root);
  await mkdir(path.join(root, "git-hooks"), { recursive: true });
  await mkdir(path.join(root, ".git", "hooks"), { recursive: true });
  await writeFile(path.join(root, "git-hooks", "pre-commit"), "#!/bin/sh\nexit 0\n", "utf8");
  return root;
}

const installed = (root: string) =>
  readFile(path.join(root, ".git", "hooks", "pre-commit"), "utf8").then(
    () => true,
    () => false,
  );

afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

describe("doctor git hook install offer", () => {
  it("never writes in a non-interactive run without the flag", async () => {
    const root = await repoWithDrift();
    const confirmImpl = vi.fn(async () => true);
    const written = await offerGitHooksInstall(root, {
      flag: false,
      interactive: false,
      confirmImpl,
      print: () => {},
    });
    expect(written).toEqual([]);
    expect(confirmImpl).not.toHaveBeenCalled();
    expect(await installed(root)).toBe(false);
  });

  it("asks on a TTY and writes nothing on no", async () => {
    const root = await repoWithDrift();
    const confirmImpl = vi.fn(async () => false);
    expect(
      await offerGitHooksInstall(root, { flag: false, interactive: true, confirmImpl }),
    ).toEqual([]);
    expect(confirmImpl).toHaveBeenCalledWith(expect.stringContaining("pre-commit"));
    expect(await installed(root)).toBe(false);
  });

  it("installs on a TTY yes", async () => {
    const root = await repoWithDrift();
    const lines: string[] = [];
    const written = await offerGitHooksInstall(root, {
      flag: false,
      interactive: true,
      confirmImpl: async () => true,
      print: (l) => lines.push(l),
    });
    expect(written).toEqual(["pre-commit"]);
    expect(lines.join("\n")).toContain("git hooks installed: pre-commit");
    expect(await installed(root)).toBe(true);
  });

  it("installs with the flag without asking", async () => {
    const root = await repoWithDrift();
    const confirmImpl = vi.fn(async () => false);
    const written = await offerGitHooksInstall(root, {
      flag: true,
      interactive: false,
      confirmImpl,
      print: () => {},
    });
    expect(written).toEqual(["pre-commit"]);
    expect(confirmImpl).not.toHaveBeenCalled();
  });

  it("does not ask when nothing drifted", async () => {
    const root = await repoWithDrift();
    await writeFile(path.join(root, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n", "utf8");
    const confirmImpl = vi.fn(async () => true);
    expect(
      await offerGitHooksInstall(root, { flag: false, interactive: true, confirmImpl }),
    ).toEqual([]);
    expect(confirmImpl).not.toHaveBeenCalled();
  });

  it("keeps a replaced hook as .bak and names the replace in the prompt", async () => {
    const root = await repoWithDrift();
    await writeFile(path.join(root, ".git", "hooks", "pre-commit"), "#!/bin/sh\nmine\n", "utf8");
    const confirmImpl = vi.fn(async () => true);
    await offerGitHooksInstall(root, {
      flag: false,
      interactive: true,
      confirmImpl,
      print: () => {},
    });
    expect(confirmImpl).toHaveBeenCalledWith(
      expect.stringContaining("replace; old copy kept as .bak"),
    );
    expect(await readFile(path.join(root, ".git", "hooks", "pre-commit.bak"), "utf8")).toBe(
      "#!/bin/sh\nmine\n",
    );
    expect(await readFile(path.join(root, ".git", "hooks", "pre-commit"), "utf8")).toBe(
      "#!/bin/sh\nexit 0\n",
    );
  });

  it("writes nothing and says why when core.hooksPath points elsewhere", async () => {
    const root = await repoWithDrift();
    const git = promisify(execFile);
    await git("git", ["init", "-q", root]);
    await git("git", ["-C", root, "config", "core.hooksPath", ".husky"]);
    const lines: string[] = [];
    const written = await offerGitHooksInstall(root, {
      flag: true,
      interactive: false,
      print: (l) => lines.push(l),
    });
    expect(written).toEqual([]);
    expect(lines.join("\n")).toContain("core.hooksPath is `.husky`");
    expect(await installed(root)).toBe(false);
  });
});
