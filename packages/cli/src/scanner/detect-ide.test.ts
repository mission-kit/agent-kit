import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { MANIFEST_RELATIVE_PATH } from "../manifest/types.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { detectIde, PACK_RULE_NAMES } from "./detect-ide.js";

const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

const roots: string[] = [];

async function tmpRoot(): Promise<string> {
  const root = await makeTempDir("agent-kit-detect-ide-");
  roots.push(root);
  return root;
}

async function touch(root: string, rel: string, content = ""): Promise<void> {
  await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await writeFile(path.join(root, rel), content);
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("detectIde", () => {
  it("does not read a kit-created .cursor/ as Cursor", async () => {
    const root = await tmpRoot();
    await touch(root, MANIFEST_RELATIVE_PATH, "{}");
    await touch(root, ".cursor/rules/ux-tone.mdc");
    expect(await detectIde(root)).toEqual({ ide: "unknown", plan: "default" });
  });

  it("falls through to VS Code when only the kit created .cursor/", async () => {
    const root = await tmpRoot();
    await touch(root, MANIFEST_RELATIVE_PATH, "{}");
    await mkdir(path.join(root, ".vscode"));
    expect(await detectIde(root)).toEqual({ ide: "vscode", plan: "vscode-pro" });
  });

  it("reads a .cursor/ that predates the kit manifest as Cursor", async () => {
    const root = await tmpRoot();
    await touch(root, ".cursor/rules/team.mdc");
    expect(await detectIde(root)).toEqual({ ide: "cursor", plan: "cursor-pro" });
  });

  it.each([".cursorrules", ".cursorignore", ".cursorindexingignore", ".cursor/mcp.json"])(
    "reads %s as Cursor after the kit is installed",
    async (rel) => {
      const root = await tmpRoot();
      await touch(root, MANIFEST_RELATIVE_PATH, "{}");
      await touch(root, rel);
      await mkdir(path.join(root, ".vscode"));
      expect(await detectIde(root)).toEqual({ ide: "cursor", plan: "cursor-pro" });
    },
  );

  it("reads a user rule next to the kit rules as Cursor after install", async () => {
    const root = await tmpRoot();
    await touch(root, MANIFEST_RELATIVE_PATH, "{}");
    await touch(root, ".cursor/rules/ux-tone.mdc");
    await touch(root, ".cursor/rules/team.mdc");
    await mkdir(path.join(root, ".vscode"));
    expect(await detectIde(root)).toEqual({ ide: "cursor", plan: "cursor-pro" });
  });

  it("does not read kit rules or ledger-managed commands as user files", async () => {
    const root = await tmpRoot();
    await touch(root, MANIFEST_RELATIVE_PATH, "{}");
    await touch(root, ".cursor/rules/ux-tone.mdc");
    await touch(root, ".cursor/commands/from-a-pack.md");
    await touch(
      root,
      ".cursor/agent-kit.managed-hashes.json",
      JSON.stringify({ schemaVersion: 1, hashes: { ".cursor/commands/from-a-pack.md": "x" } }),
    );
    await mkdir(path.join(root, ".vscode"));
    expect(await detectIde(root)).toEqual({ ide: "vscode", plan: "vscode-pro" });
  });

  it("knows every rule the kit packs install, and does not read one as a user file", async () => {
    const packs = path.join(REPOSITORY_ROOT, "registry/packs");
    const names: string[] = [];
    for (const id of (await readdir(packs)).filter((name) => !name.endsWith(".json"))) {
      const pack = JSON.parse(await readFile(path.join(packs, id, "pack.json"), "utf8")) as {
        members: Array<{ kind: string; source: string }>;
      };
      for (const member of pack.members) {
        if (member.kind === "rule") names.push(path.posix.basename(member.source));
      }
    }
    expect([...PACK_RULE_NAMES].sort()).toEqual(names.sort());

    const root = await tmpRoot();
    await touch(root, MANIFEST_RELATIVE_PATH, "{}");
    for (const name of names) await touch(root, `.cursor/rules/${name}`);
    expect(await detectIde(root)).toEqual({ ide: "unknown", plan: "default" });
  });

  it("reports unknown for an empty repository", async () => {
    expect(await detectIde(await tmpRoot())).toEqual({ ide: "unknown", plan: "default" });
  });
});
