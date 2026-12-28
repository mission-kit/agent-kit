/**
 * The private temp root of one test run, shared by the vitest guard
 * (`./vitest-global-setup.ts`) and the `node --test` guard (`scripts/node-test-tmp-guard.mjs`).
 *
 * Both remove their root at the end. A run that is killed (an agent's timeout, a closed
 * terminal) does not get there and leaves thousands of files, so the next run removes the
 * roots of runs that are gone: `<prefix><pid>-XXXXXX`, no process with that pid, and no new
 * entry for an hour. The hour protects a live run in another pid namespace (a container with
 * the same temp dir).
 */
import { lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

const STALE_AFTER_MS = 60 * 60 * 1000;

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH"; // EPERM: it exists and belongs to someone else.
  }
}

/** Remove the roots in `dir` that killed runs left. */
function removeDeadRoots(dir, prefix) {
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(prefix)) continue;
    const pid = /^([1-9]\d*)-\w{6}$/.exec(name.slice(prefix.length))?.[1];
    if (pid === undefined || isAlive(Number(pid))) continue;
    const root = path.join(dir, name);
    try {
      const info = lstatSync(root);
      if (!info.isDirectory() || info.uid !== process.getuid?.()) continue;
      if (Date.now() - info.mtimeMs < STALE_AFTER_MS) continue;
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Another run removes it at the same time, or a file cannot be removed: not this run's problem.
    }
  }
}

/** Create the root of this run in `dir` and return its path; the caller removes it. */
export function makeRunRoot(dir, prefix) {
  removeDeadRoots(dir, prefix);
  return mkdtempSync(path.join(dir, `${prefix}${process.pid}-`));
}
