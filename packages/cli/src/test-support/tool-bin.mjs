/**
 * A PATH directory with only the named tools, for tests that need a program to be missing.
 *
 * `/usr/bin:/bin` is not such a PATH: a distribution package puts `node` there. Plain .mjs so
 * the vitest files in this package and the `node --test` files in `scripts/` share it.
 */
import { accessSync, constants, realpathSync, statSync, symlinkSync } from "node:fs";
import path from "node:path";

function resolveTool(tool) {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, tool);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return realpathSync(file);
    } catch {
      // Not in this entry.
    }
  }
  throw new Error(`test tool not found on PATH: ${tool}`);
}

/**
 * Link each tool into `dir` and return `dir`. The link keeps the tool's name, so a multi-call
 * binary (busybox, coreutils) still reads the right argv[0]. The caller owns and removes `dir`.
 */
export function linkTools(dir, tools) {
  for (const tool of tools) symlinkSync(resolveTool(tool), path.join(dir, tool));
  return dir;
}
