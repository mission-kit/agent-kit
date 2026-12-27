import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyRegistryFile } from "../lifecycle/apply.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { addCommand } from "./add.js";
import { performInstall } from "./install.js";

const KIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const MANIFEST = ".cursor/agent-kit.json";

const read = (root: string, rel: string) => readFile(path.join(root, rel), "utf8");
async function put(root: string, rel: string, text: string): Promise<void> {
  await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await writeFile(path.join(root, rel), text);
}

describe("install and add in a repository with files of the user", () => {
  const printed: string[] = [];
  beforeEach(() => {
    printed.length = 0;
    for (const method of ["log", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => {
        printed.push(parts.map(String).join(" "));
      });
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it("keeps the files that were there before the first install, and names them", async () => {
    const root = await makeTempDir("ak-first-install-");
    const own = [
      ".cursor/hooks.json",
      ".cursor/rules/ux-tone.mdc",
      "git-hooks/prepare-commit-msg",
      "autogit/gitupdate.md",
    ];
    for (const rel of own) await put(root, rel, '{"mine":true}\n');
    await performInstall({ cwd: root, registry: KIT_ROOT });

    for (const rel of own) expect(await read(root, rel), rel).toBe('{"mine":true}\n');
    const manifest = JSON.parse(await read(root, MANIFEST));
    expect(manifest.protected).toEqual(expect.arrayContaining(own));
    for (const rel of own) expect(printed.join("\n")).toContain(rel);
    expect(await read(root, ".cursor/rules/memory-loop.mdc")).not.toBe("");

    // The next install keeps them too.
    await performInstall({ cwd: root, registry: KIT_ROOT });
    for (const rel of own) expect(await read(root, rel), rel).toBe('{"mine":true}\n');
  }, 60_000);

  it("keeps them too when the first install stopped halfway and runs again", async () => {
    const root = await makeTempDir("ak-first-install-");
    const outside = await makeTempDir("ak-first-install-out-");
    await put(root, ".cursor/hooks.json", "mine\n");
    await symlink(outside, path.join(root, "autogit"));
    await expect(performInstall({ cwd: root, registry: KIT_ROOT })).rejects.toThrow("symlink");
    await expect(lstat(path.join(root, MANIFEST))).rejects.toThrow("ENOENT");
    await rm(path.join(root, "autogit"));
    await performInstall({ cwd: root, registry: KIT_ROOT });
    expect(await read(root, ".cursor/hooks.json")).toBe("mine\n");
    expect(printed.join("\n")).toContain("Kept 1 file(s)");
  }, 60_000);

  it("keeps `overrides` when it runs again, and the file they pin", async () => {
    const root = await makeTempDir("ak-reinstall-");
    await performInstall({ cwd: root, registry: KIT_ROOT });
    const rule = ".cursor/rules/ux-tone.mdc";
    const overrides = [{ path: rule, replaces: rule }];
    const manifest = JSON.parse(await read(root, MANIFEST));
    await put(root, MANIFEST, JSON.stringify({ ...manifest, overrides }));
    await put(root, rule, "MINE\n");
    await performInstall({ cwd: root, registry: KIT_ROOT });
    expect(JSON.parse(await read(root, MANIFEST)).overrides).toEqual(overrides);
    expect(await read(root, rule)).toBe("MINE\n");
  }, 60_000);

  it("writes no file outside the project through a link", async () => {
    const root = await makeTempDir("ak-install-links-");
    const outside = await makeTempDir("ak-install-links-out-");
    await mkdir(path.join(outside, "claude"));
    await writeFile(path.join(outside, "ignore"), "theirs\n");
    await symlink(path.join(outside, "claude"), path.join(root, ".claude"));
    await symlink(path.join(outside, "CLAUDE.md"), path.join(root, "CLAUDE.md"));
    await symlink(path.join(outside, "ignore"), path.join(root, ".gitignore"));
    await performInstall({ cwd: root, registry: KIT_ROOT });
    expect(await readFile(path.join(outside, "ignore"), "utf8")).toBe("theirs\n");
    await expect(lstat(path.join(outside, "CLAUDE.md"))).rejects.toThrow("ENOENT");
    await expect(lstat(path.join(outside, "claude/commands"))).rejects.toThrow("ENOENT");
  }, 60_000);

  it("`add` leaves the version of the core files it does not write", async () => {
    const root = await makeTempDir("ak-add-version-");
    await put(root, MANIFEST, JSON.stringify({ schemaVersion: 1, version: "6.20.0" }));
    const run = addCommand.run as unknown as (ctx: { args: object }) => Promise<void>;
    await run({ args: { _: [], id: "clean-code", pack: true, cwd: root, registry: KIT_ROOT } });
    const manifest = JSON.parse(await read(root, MANIFEST));
    expect(manifest.packs).toEqual(["clean-code"]);
    expect(manifest.version).toBe("6.20.0");
  }, 30_000);

  it("restores a kit file that a killed copy left empty", async () => {
    const root = await makeTempDir("ak-empty-copy-");
    const rel = ".cursor/hooks/pre-commit/check-secrets.sh";
    await copyRegistryFile(KIT_ROOT, root, rel, rel, []);
    const { mode } = await lstat(path.join(root, rel));
    await put(root, rel, "");
    expect(await copyRegistryFile(KIT_ROOT, root, rel, rel, [])).toBe("written");
    expect(await read(root, rel)).toBe(await read(KIT_ROOT, rel));
    expect((await lstat(path.join(root, rel))).mode).toBe(mode);
  });

  const add = (root: string, id: string, kind: "skill" | "pack") =>
    addCommand.run?.({
      args: { _: [], id, [kind]: true, cwd: root, registry: KIT_ROOT },
      rawArgs: [],
      cmd: addCommand,
    } as never);

  it("keeps them when `add` runs before the first install", async () => {
    const root = await makeTempDir("ak-add-first-");
    const own = [".cursor/hooks.json", ".cursor/rules/ux-tone.mdc", "autogit/gitupdate.md"];
    for (const rel of own) await put(root, rel, "mine\n");
    await add(root, "clean-code", "skill");
    for (const rel of own) expect(printed.join("\n")).toContain(rel);
    await performInstall({ cwd: root, registry: KIT_ROOT });
    for (const rel of own) expect(await read(root, rel), rel).toBe("mine\n");
  }, 60_000);

  it("keeps a file that a pack added later also has", async () => {
    const rule = ".cursor/rules/cursor-skills-devops.mdc";
    const byAdd = await makeTempDir("ak-add-pack-");
    await performInstall({ cwd: byAdd, registry: KIT_ROOT });
    await put(byAdd, rule, "mine\n");
    await add(byAdd, "devops", "pack");
    expect(await read(byAdd, rule)).toBe("mine\n");
    expect(printed.join("\n")).toContain(rule);

    const byInstall = await makeTempDir("ak-install-pack-");
    await performInstall({ cwd: byInstall, registry: KIT_ROOT });
    await put(byInstall, rule, "mine\n");
    await performInstall({ cwd: byInstall, registry: KIT_ROOT, pack: "devops" });
    expect(await read(byInstall, rule)).toBe("mine\n");
  }, 60_000);

  it("does not take the files of the kit for the user's on a second install", async () => {
    const root = await makeTempDir("ak-second-install-");
    await put(root, "package.json", '{"name":"x","scripts":{"test":"vitest"}}\n');
    await put(root, "package-lock.json", "{}\n");
    await performInstall({ cwd: root, registry: KIT_ROOT });
    const first = JSON.parse(await read(root, MANIFEST));
    await performInstall({ cwd: root, registry: KIT_ROOT });
    const second = JSON.parse(await read(root, MANIFEST));
    expect(second.protected).toEqual(first.protected);
    expect(second.skills).toEqual(first.skills);
    expect(second.packs).toEqual(first.packs);
  }, 60_000);

  it("does not keep a file of the kit that the core and a pack both write", async () => {
    const root = await makeTempDir("ak-two-sources-");
    const rel = ".cursor/context/templates/context-pack.md";
    const install = () =>
      performInstall({ cwd: root, registry: KIT_ROOT, pack: "context-management" });
    await install();
    await rm(path.join(root, MANIFEST));
    await install();
    expect(JSON.parse(await read(root, MANIFEST)).protected).not.toContain(rel);
  }, 60_000);

  it("says that a linked .gitignore got no lines", async () => {
    const root = await makeTempDir("ak-linked-ignore-");
    await put(root, "base", "dist/\n");
    await symlink("base", path.join(root, ".gitignore"));
    await performInstall({ cwd: root, registry: KIT_ROOT });
    expect(await read(root, "base")).toBe("dist/\n");
    expect(printed.join("\n")).toMatch(/\.gitignore.* is a symlink/);
  }, 60_000);

  it("announces no change to a file it keeps", async () => {
    const root = await makeTempDir("ak-preview-");
    await put(root, "autogit/gitupdate.md", "mine\n");
    await put(root, "git-hooks/prepare-commit-msg", "mine\n");
    let preview = "";
    const confirmWrites = async (plan: unknown) => {
      preview = JSON.stringify(plan);
      return false;
    };
    await expect(
      performInstall({ cwd: root, registry: KIT_ROOT, confirmWrites }),
    ).rejects.toThrow();
    expect(preview).toMatch(/hooks/);
    expect(preview).not.toMatch(/git-hooks/);

    await performInstall({ cwd: root, registry: KIT_ROOT });
    await expect(
      performInstall({ cwd: root, registry: KIT_ROOT, confirmWrites }),
    ).rejects.toThrow();
    expect(preview).not.toMatch(/git-hooks/);
  }, 60_000);
});
