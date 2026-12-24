/**
 * A repository on the Mission Kit 7 layout: the 6.x commands that write kit files stop
 * before the first write, and the hooks neither fail nor recreate the 6.x folder.
 */
import { execFileSync } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CommandDef } from "citty";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addCommand } from "../commands/add.js";
import { doctorCommand } from "../commands/doctor.js";
import { initCommand } from "../commands/init.js";
import { installCommand, performInstall } from "../commands/install.js";
import { applyUpdateAtRoot, updateCommand } from "../commands/update.js";
import { buildSessionStartAdditionalContext } from "../hooks/session-start.js";
import { listTree, makeFixtureRegistry } from "../test-support/fixture-registry.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { L0_ARTIFACTS } from "./l0.js";
import { NEXT_LAYOUT_MESSAGE, usesNextLayout } from "./next-layout.js";

const MANIFEST = ".missionkit/manifest.json";
const OLD_MANIFEST = ".cursor/agent-kit.json";

let root: string;
let registry: string;
let stderr: string[];

async function write(rel: string, text: string) {
  await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await writeFile(path.join(root, rel), text);
}

/** Every file with its content and modification time. */
async function snapshot(): Promise<string[]> {
  const files = await listTree(root);
  return Promise.all(
    files.map(async (rel) => {
      const file = path.join(root, rel);
      return `${rel} ${(await stat(file)).mtimeMs} ${await readFile(file, "utf8")}`;
    }),
  );
}

beforeEach(async () => {
  root = await makeTempDir("ak-next-layout-");
  registry = (await makeFixtureRegistry(L0_ARTIFACTS.map((a) => a.source))).root;
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  await write(MANIFEST, '{"version":"7.0.0"}\n');
  await write(".missionkit/HANDOFF.md", "- **Plan:** none\n");
  await write("AGENTS.md", "mine\n");
  stderr = [];
  vi.spyOn(console, "error").mockImplementation((line) => void stderr.push(String(line)));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe("commands that write kit files", () => {
  // biome-ignore lint/suspicious/noExplicitAny: each command has its own argument types.
  const cases: [string, CommandDef<any>, Record<string, unknown>][] = [
    ["install", installCommand, { yes: true, claude: true }],
    ["install --dry-run", installCommand, { yes: true, "dry-run": true }],
    ["install --force-root", installCommand, { yes: true, "force-root": true }],
    ["init", initCommand, { yes: true }],
    ["update", updateCommand, { yes: true, claude: true }],
    ["update --force", updateCommand, { yes: true, force: true, "allow-stale-cli": true }],
    ["add", addCommand, { id: "fixture-core" }],
    ["doctor", doctorCommand, {}],
    [
      "doctor --fix-safe --install-git-hooks",
      doctorCommand,
      { "fix-safe": true, "install-git-hooks": true },
    ],
  ];

  it.each(cases)("%s stops with exit 1 and changes nothing", async (_name, command, args) => {
    const sub = path.join(root, "packages", "app");
    await mkdir(sub, { recursive: true });
    for (const both of [false, true]) {
      // Also with a 6.x manifest left beside the new one.
      if (both) await write(OLD_MANIFEST, '{"schemaVersion":1,"version":"6.36.0"}\n');
      const before = await snapshot();
      for (const cwd of [root, sub]) {
        process.exitCode = undefined;
        stderr = [];
        await command.run?.({
          args: { cwd, registry, ...args },
          rawArgs: [],
          cmd: command,
        } as never);
        expect(process.exitCode).toBe(1);
        expect(stderr).toEqual([NEXT_LAYOUT_MESSAGE]);
      }
      expect(await snapshot()).toEqual(before);
    }
  });

  it("the install and update functions refuse too, for callers without the command", async () => {
    const before = await snapshot();
    await expect(performInstall({ cwd: root, registry })).rejects.toThrow(NEXT_LAYOUT_MESSAGE);
    expect(await applyUpdateAtRoot(root, { registry })).toEqual({
      status: "refused",
      reason: NEXT_LAYOUT_MESSAGE,
    });
    expect(await snapshot()).toEqual(before);
  });

  it("names the command to run", () => {
    expect(NEXT_LAYOUT_MESSAGE).toBe(
      "This repository uses the Mission Kit 7 layout (.missionkit/manifest.json). Run: npx missionkit@7 update",
    );
  });
});

describe("usesNextLayout", () => {
  it("needs the manifest, not the folder, and stops at the repository root", async () => {
    expect(await usesNextLayout(root)).toBe(true);
    const nested = path.join(root, "vendor", "other");
    await mkdir(path.join(nested, ".git"), { recursive: true });
    expect(await usesNextLayout(nested)).toBe(false);
    await mkdir(path.join(nested, ".missionkit"));
    expect(await usesNextLayout(nested)).toBe(false);
  });
});

describe("session-start hook", () => {
  it("says the kit state is not loaded and writes nothing", async () => {
    const before = await snapshot();
    const { additional_context: text } = await buildSessionStartAdditionalContext(root);
    expect(text).toContain("session hard rules");
    expect(text).toContain(NEXT_LAYOUT_MESSAGE);
    expect(text).not.toContain("No handoff file yet");
    expect(await snapshot()).toEqual(before);
  });
});
