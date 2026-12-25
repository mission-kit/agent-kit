import { readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * The main checkout of the repository `dir` belongs to: linked worktrees answer the checkout
 * that holds the shared `.git` folder. Null outside a repository.
 *
 * Reads the `.git` entry only and starts no process, so the session-start hook can call it.
 * A submodule, or a `.git` file whose shared folder is not called `.git`, answers its own
 * top folder, as `agent-kit worktree new` does.
 */
export function findMainCheckout(dir: string): string | null {
  let top = path.resolve(dir);
  for (;;) {
    const entry = path.join(top, ".git");
    const stat = statSync(entry, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return top;
    if (stat?.isFile()) return sharedCheckout(top, entry);
    const parent = path.dirname(top);
    if (parent === top) return null;
    top = parent;
  }
}

function sharedCheckout(top: string, gitFile: string): string {
  try {
    const gitdir = /^gitdir: (.+?)\r?\n?$/.exec(readFileSync(gitFile, "utf8"))?.[1];
    if (!gitdir) return top;
    const own = path.resolve(top, gitdir);
    const common = path.resolve(own, readFileSync(path.join(own, "commondir"), "utf8").trim());
    return path.basename(common) === ".git" ? path.dirname(common) : top;
  } catch {
    return top;
  }
}
