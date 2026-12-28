/**
 * Vitest globalSetup (packages/cli/vitest.config.ts `globalSetup`): the
 * temp-dir hygiene guard.
 *
 * For the whole run, TMPDIR/TMP/TEMP point at a private root
 * `<os.tmpdir()>/agent-kit-vitest-<pid>-XXXXXX`; test workers and the CLI children
 * they spawn inherit it, so every `os.tmpdir()` dir of the run lands there.
 * At teardown the run fails when the root still holds an entry, naming each
 * one; the root is removed either way, so a leak never outlives the run. The
 * root of a run that was killed is removed by a later run (`makeRunRoot`).
 * Counting inside a private root instead of diffing the shared `/tmp` keeps
 * the guard deterministic next to other suites on the same host.
 *
 * Tests create temp dirs through `makeTempDir`/`makeTempDirSync`
 * (`./temp-dir.ts`), which removes them at file end.
 */
import { readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { makeRunRoot } from "./run-temp-root.mjs";

const TMP_ENV_KEYS = ["TMPDIR", "TMP", "TEMP"] as const;

/**
 * Caches of tools the suite runs, not test dirs (tsx: `<tmpdir>/tsx-<uid>`,
 * `<tmpdir>/tsx-cache-<uid>` from tsx 4.23.16). A new entry widens the guard: it
 * needs an operator Ask recorded in the PR body (AGENTS.md).
 */
const TOOL_CACHE_ENTRIES = [/^tsx-(?:cache-)?\d+$/];

/** Entries of `root` that a test left behind (tool caches excluded), sorted. */
export function leftoverTempEntries(root: string): string[] {
  return readdirSync(root)
    .filter((name) => !TOOL_CACHE_ENTRIES.some((re) => re.test(name)))
    .sort();
}

/** The failure message for leftover entries. */
export function formatTempLeak(root: string, entries: string[]): string {
  const shown = entries.slice(0, 50).map((name) => `  ${name}`);
  if (entries.length > shown.length) shown.push(`  ... and ${entries.length - shown.length} more`);
  return [
    `temp-dir hygiene: the test run left ${entries.length} entr${entries.length === 1 ? "y" : "ies"} in its private temp root ${root}:`,
    ...shown,
    "Create test temp dirs with makeTempDir/makeTempDirSync (src/test-support/temp-dir.ts), or remove them in the test.",
  ].join("\n");
}

export default function setup(): () => void {
  const saved = new Map(TMP_ENV_KEYS.map((key) => [key, process.env[key]]));
  const root = makeRunRoot(tmpdir(), "agent-kit-vitest-");
  for (const key of TMP_ENV_KEYS) process.env[key] = root;

  return function teardown(): void {
    for (const [key, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    let leftover: string[];
    try {
      leftover = leftoverTempEntries(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    if (leftover.length > 0) throw new Error(formatTempLeak(root, leftover));
  };
}
