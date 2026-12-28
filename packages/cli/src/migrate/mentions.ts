/** Files the migration does not change and that still name a path that moved. */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { isRealWriteTargetContained } from "../lifecycle/paths.js";
import { KIT_OWNED_IGNORE_PATTERNS } from "../scanner/detect-repository.js";
import { git, gitLines } from "./git.js";
import { mapNewPath, mapPathsInText, NEW_ROOT, OLD_ROOT } from "./mapping.js";
import { type MigrationPlan, POINTER_FILES } from "./plan.js";

export interface Mentions {
  /** Git hooks. One that skips a missing folder stops checking without a message. */
  hooks: string[];
  /** Other tracked files: CI, scripts, documents. */
  files: string[];
}

/** The lines the 6.x kit added are of no use after the move; only the user's own ones count. */
const KIT_IGNORE_LINES = new Set(
  KIT_OWNED_IGNORE_PATTERNS.map((line) => {
    const bare = line.replace(/\/$/, "");
    return (mapNewPath(bare) ?? bare) + line.slice(bare.length);
  }),
);

const withoutKitLines = (text: string) =>
  text
    .split(/\r?\n/)
    .filter((line) => !KIT_IGNORE_LINES.has(line.trim()))
    .join("\n");

export async function findMentions(
  root: string,
  plan: Pick<MigrationPlan, "stays" | "pointers">,
  /** Kit files outside the kit folder that the same `update` writes again. */
  rewritten: readonly string[] = [],
): Promise<Mentions> {
  const keep = new Set(plan.stays);
  const readText = (abs: string) => readFile(abs, "utf8").catch(() => "");
  const moved = (text: string) => mapPathsInText(text, "new", keep) !== text;

  const hooks: string[] = [];
  const { stdout } = await git(root, ["rev-parse", "--git-path", "hooks"]);
  const folder = stdout.trim();
  if (folder) {
    const abs = path.resolve(root, folder);
    for (const name of (await readdir(abs).catch(() => [])).sort()) {
      if (name.endsWith(".sample")) continue;
      const text = await readText(path.join(abs, name));
      // The kit's own hook holds the folder in a variable, so any mention counts here.
      if (text.includes(OLD_ROOT)) hooks.push(path.relative(root, path.join(abs, name)));
    }
  }

  const files: string[] = [];
  const skip = new Set([...plan.pointers, ...hooks, ...rewritten]);
  for (const rel of await gitLines(root, ["grep", "-lzF", "-e", `${OLD_ROOT}/`])) {
    if (skip.has(rel) || rel.startsWith(`${OLD_ROOT}/`) || rel.startsWith(`${NEW_ROOT}/`)) continue;
    const text = await readText(path.join(root, rel));
    if (moved(rel === ".gitignore" ? withoutKitLines(text) : text)) files.push(rel);
  }
  // Settings behind a link that leaves the repository: not written, and they name moved files.
  for (const rel of POINTER_FILES) {
    if (skip.has(rel) || files.includes(rel)) continue;
    const abs = path.join(root, rel);
    if (!(await isRealWriteTargetContained(root, abs)) && moved(await readText(abs))) {
      files.push(rel);
    }
  }
  return { hooks, files };
}
