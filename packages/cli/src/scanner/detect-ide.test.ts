import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MANIFEST_RELATIVE_PATH } from "../manifest/types.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { detectIde } from "./detect-ide.js";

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

  it("reports unknown for an empty repository", async () => {
    expect(await detectIde(await tmpRoot())).toEqual({ ide: "unknown", plan: "default" });
  });
});
