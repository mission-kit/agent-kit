/**
 * Snapshot of what a fresh install writes, so a change that should not alter the installed
 * output (plan mission-kit-7-neutral-layout, v2 PRs 2 to 7) can show that it did not.
 *
 * Only the layout and the generated files are pinned. The registry is a fixture with the
 * real L0 file set and stand-in contents (`test-support/fixture-registry.ts`):
 *   - a file copied from the registry reads `copy <source>`: editing a command, rule or skill
 *     does not touch the snapshot; moving, adding or dropping one does;
 *   - a file the CLI generates reads `sha256`, after the CLI version, timestamps and the
 *     repository fingerprint are replaced by fixed text;
 *   - a scan report of this machine reads `present`.
 * An intended change: `pnpm --dir packages/cli exec vitest run src/layout -u`, and say in the
 * PR why the installed output changes.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { performInstall } from "../commands/install.js";
import type { HarnessId } from "../harness/types.js";
import { L0_ARTIFACTS } from "../lifecycle/l0.js";
import { KIT_VERSION } from "../lifecycle/version.js";
import {
  FIXTURE_PACK_ID,
  fixtureContent,
  listTree,
  makeFixtureRegistry,
} from "../test-support/fixture-registry.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { KIT_PATHS } from "../utils/kit-paths.js";

const MACHINE_REPORTS: string[] = [KIT_PATHS.local.readiness];

function normalize(content: string): string {
  return content
    .replaceAll(KIT_VERSION, "<version>")
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "<time>")
    .replace(/("repositoryFingerprint": ")[0-9a-f]{64}/g, "$1<fingerprint>");
}

async function describeInstall(root: string, sources: readonly string[]): Promise<string> {
  const copies = new Map(sources.map((source) => [fixtureContent(source), source]));
  const lines: string[] = [];
  for (const rel of await listTree(root)) {
    const content = await readFile(path.join(root, rel), "utf8");
    const executable = ((await stat(path.join(root, rel))).mode & 0o100) !== 0 ? " +x" : "";
    const source = copies.get(content);
    const what = MACHINE_REPORTS.includes(rel)
      ? "present"
      : source
        ? `copy ${source}`
        : `sha256 ${createHash("sha256").update(normalize(content)).digest("hex")}`;
    lines.push(`${rel}${executable}: ${what}`);
  }
  return `${lines.join("\n")}\n`;
}

async function freshInstall(harnesses: HarnessId[]): Promise<string> {
  const registry = await makeFixtureRegistry(L0_ARTIFACTS.map((a) => a.source));
  const root = await makeTempDir("ak-fresh-install-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  await performInstall({
    cwd: root,
    registry: registry.root,
    pack: FIXTURE_PACK_ID,
    harnesses,
  });
  return describeInstall(root, registry.sources);
}

describe("fresh install output", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["with the Claude Code set", ["claude"] as HarnessId[], "fresh-install-claude.txt"],
    ["with the Qwen Code set", ["qwen"] as HarnessId[], "fresh-install-qwen.txt"],
    ["with the Codex set", ["codex"] as HarnessId[], "fresh-install-codex.txt"],
    ["without either", [] as HarnessId[], "fresh-install.txt"],
  ])("%s matches the snapshot", async (_name, harnesses, file) => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(await freshInstall(harnesses)).toMatchFileSnapshot(`./__snapshots__/${file}`);
  });
});
