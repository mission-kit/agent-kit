/**
 * Temp dirs for tests that clean up after themselves.
 *
 * `makeTempDir(prefix)` / `makeTempDirSync(prefix)` create a fresh dir under
 * `os.tmpdir()` (like `mkdtemp(path.join(tmpdir(), prefix))`) and register the
 * exact path. `src/test-support/vitest-setup.ts` calls `removeTempDirs()` in a
 * per-file `afterAll`, so every dir a test file made is gone when the file
 * ends. Only registered paths are removed, never a wildcard, so concurrent
 * suites on the same host do not touch each other's dirs.
 *
 * Sync `node:fs` on purpose: a test file that `vi.mock`s `node:fs/promises`
 * must not change how its temp dirs are created or removed.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// On globalThis, not module scope: a test that calls vi.resetModules() gets a
// fresh copy of this module, and its dirs must still reach the setup file's
// afterAll.
const REGISTRY_KEY = Symbol.for("agent-kit.test-temp-dirs");
const registry = globalThis as { [REGISTRY_KEY]?: Set<string> };
registry[REGISTRY_KEY] ??= new Set<string>();
const registered: Set<string> = registry[REGISTRY_KEY];

/** Create `<os.tmpdir()>/<prefix>XXXXXX` and register it for removal at file end. */
export function makeTempDirSync(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  registered.add(dir);
  return dir;
}

/** Async twin of {@link makeTempDirSync} (drop-in for `await mkdtemp(...)`). */
export async function makeTempDir(prefix: string): Promise<string> {
  return makeTempDirSync(prefix);
}

/** Paths registered and not yet removed (for the hygiene tests). */
export function registeredTempDirs(): string[] {
  return [...registered];
}

/**
 * Remove every registered dir (recursive, force) and forget it. A dir that
 * cannot be removed is reported after the others are tried, so one failure
 * does not leave the rest behind.
 */
export function removeTempDirs(): void {
  const failures: string[] = [];
  for (const dir of registered) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      failures.push(`${dir}: ${(err as Error).message}`);
    }
  }
  registered.clear();
  if (failures.length > 0) {
    throw new Error(`test temp dirs not removed:\n${failures.join("\n")}`);
  }
}
