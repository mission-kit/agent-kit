/**
 * Where each path of a 6.x repository goes in the 7 layout (ADR
 * 2026-12-22_neutral-layout-missionkit-folder, point 1). Both sides come from the path table
 * in `dashboard/lib/kit-paths.mjs`, so a path named there needs no second entry here.
 */
import { kitLayout, NEXT_ROOT as NEW_ROOT, OLD_ROOT } from "../utils/kit-paths.js";

export { NEW_ROOT, OLD_ROOT };

const OLD = kitLayout({ target: OLD_ROOT }).KIT_PATHS;
const NEW = kitLayout({ target: NEW_ROOT }).KIT_PATHS;

export type PathGroup = "kit" | "contract" | "local";

interface Entry {
  group: PathGroup;
  key: string;
  from: string;
  to: string;
}

const GROUPS: readonly PathGroup[] = ["kit", "contract", "local"];

/** Most specific first: `context/claims` before `context`. */
const ENTRIES: readonly Entry[] = GROUPS.flatMap((group) => {
  const to: Record<string, string> = { ...NEW[group] };
  return Object.entries(OLD[group]).map(([key, from]) => ({
    group,
    key,
    from,
    to: to[key] as string,
  }));
}).sort((a, b) => b.from.length - a.from.length);

export interface MappedPath {
  group: PathGroup;
  /** Key of the table entry that holds the path, for example `plans`. */
  key: string;
  to: string;
}

/** The 7 path of a 6.x path or glob, or null for a path the table does not name. */
export function mapOldPath(rel: string): MappedPath | null {
  for (const { group, key, from, to } of ENTRIES) {
    if (rel === from) return { group, key, to };
    if (rel.startsWith(`${from}/`)) return { group, key, to: `${to}${rel.slice(from.length)}` };
  }
  return null;
}

const BY_TARGET = [...ENTRIES].sort((a, b) => b.to.length - a.to.length);

/** Inverse of `mapOldPath`. */
export function mapNewPath(rel: string): string | null {
  for (const { from, to } of BY_TARGET) {
    if (rel === to) return from;
    if (rel.startsWith(`${to}/`)) return from + rel.slice(to.length);
  }
  return null;
}

/** A path of either kit folder in a text. Not `~/.cursor/` or another absolute path. */
const IN_TEXT = (root: string) =>
  new RegExp(
    `(?<![\\w.-]|~/|HOME\\}/|(?<!\\$CLAUDE_PROJECT_DIR|\\$AGENT_KIT_CODEX_DIR)(?<=[\\w.-])/)\\${root}/[\\w./*-]*[\\w/*]`,
    "g",
  );

/**
 * Every kit path in `text` by its name in the other layout. `keep` holds paths that did not
 * move, for example the user's own rules.
 */
export function mapPathsInText(
  text: string,
  direction: "new" | "old",
  keep: ReadonlySet<string> = new Set(),
): string {
  const [root, map] =
    direction === "new"
      ? [OLD_ROOT, (rel: string) => mapOldPath(rel)?.to]
      : [NEW_ROOT, (rel: string) => mapNewPath(rel)];
  return text.replace(IN_TEXT(root), (match) => {
    const bare = match.replace(/\/+$/, "");
    if (keep.has(match)) return match;
    const mapped = map(bare);
    return mapped ? mapped + match.slice(bare.length) : match;
  });
}

/** `rel` (below the kit folder, by its 6.x name) at the target root of a test or a run. */
export function kitPathAt(target: string, rel: string): string {
  const old = `${OLD_ROOT}/${rel}`;
  if (target !== NEW_ROOT) return `${target}/${rel}`;
  return mapOldPath(old)?.to ?? `${target}/${rel}`;
}
