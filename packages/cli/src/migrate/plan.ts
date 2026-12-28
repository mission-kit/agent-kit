/** What a migration from `.cursor/` to `.missionkit/` would do. Read-only. */
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import path from "node:path";
import { isRealWriteTargetContained } from "../lifecycle/paths.js";
import { exists, git, gitLines } from "./git.js";
import { mapOldPath, NEW_ROOT, OLD_ROOT, type PathGroup } from "./mapping.js";

export interface Move {
  from: string;
  to: string;
  group: PathGroup;
  /** Table key that holds the file, for example `plans`. */
  key: string;
  /** SHA-256 of the content (the target of a symlink), taken before anything moves. */
  sha256: string;
  /** Git index entry (`mode sha`) of a tracked file. */
  index?: string;
  /** Git index flags of a tracked file (`update-index --<flag>`). */
  flags?: IndexFlag[];
  /** A file of the user in a folder of the kit; it moves because a setting names it. */
  own?: true;
}

export type IndexFlag = "skip-worktree" | "assume-unchanged";

export interface MigrationPlan {
  moves: Move[];
  /** Files in `.cursor/` that are not the kit's: they stay. */
  stays: string[];
  /** Files outside the kit folder in which kit paths change. */
  pointers: string[];
  /** Reasons to stop before anything is written; a person has to act. */
  blockers: string[];
  /** Lines for `.missionkit/.gitignore`. */
  ignore: string[];
  /** Lines for the clone's own exclude file: names that no committed file may show. */
  exclude: string[];
  /** Tracked files that go to the ignored `local/`: Git keeps tracking them. */
  trackedLocal: string[];
}

/** Folders where people keep their own files beside the kit's, and other tools read both. */
const SHARED_KEYS = new Set([
  "commands",
  "rules",
  "agents",
  "scripts",
  "hooks",
  "hooksAgent",
  "hooksPreCommit",
]);

/** The adapter of the Grok Build desktop app stays where that app reads it. */
export const HOOKS_JSON_REL = `${OLD_ROOT}/hooks.json`;

/** Folders where the kit writes one pointer per command, beside the files of the project. */
const POINTER_FOLDERS = [".claude/commands", ".qwen/commands", ".agents/skills"];

/** Files the kit creates or merges into, with paths of the kit folder in them. */
export const POINTER_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  ".claude/commands/agent-kit.md",
  ".claude/settings.json",
  ".qwen/settings.json",
  ".codex/hooks.json",
  HOOKS_JSON_REL,
];

/** Files below `rel` as POSIX paths from `root`; symlinks are listed, never followed. */
export async function listFiles(root: string, rel: string): Promise<string[]> {
  const info = await lstat(path.join(root, rel)).catch(() => null);
  if (!info) return [];
  if (!info.isDirectory()) return [rel];
  const out: string[] = [];
  for (const entry of await readdir(path.join(root, rel), { withFileTypes: true })) {
    const child = `${rel}/${entry.name}`;
    if (entry.isDirectory()) out.push(...(await listFiles(root, child)));
    else out.push(child);
  }
  return out.sort();
}

export async function hashFile(abs: string): Promise<string> {
  const info = await lstat(abs);
  const content = info.isSymbolicLink() ? await readlink(abs) : await readFile(abs);
  return createHash("sha256").update(content).digest("hex");
}

/** Regular files outside the kit folder in which the migration changes paths. */
async function pointerFiles(root: string, ledger: ReadonlySet<string>): Promise<string[]> {
  const found: string[] = [];
  for (const place of POINTER_FOLDERS) {
    found.push(...(await listFiles(root, place)).filter((rel) => ledger.has(rel)));
  }
  for (const rel of POINTER_FILES) if (!found.includes(rel)) found.push(rel);
  const out: string[] = [];
  for (const rel of found) {
    const info = await lstat(path.join(root, rel)).catch(() => null);
    // A linked `.claude/` can belong to other repositories too: nothing is written through it.
    if (info?.isFile() && (await isRealWriteTargetContained(root, path.join(root, rel)))) {
      out.push(rel);
    }
  }
  return out;
}

/** An exact path below the 6.x folder. */
const NAMED = new RegExp(`\\${OLD_ROOT}/[\\w./-]+\\w`, "g");

/** Project commands, rules, agents and hooks that a coding agent's configuration names. */
async function pointedAt(root: string): Promise<Set<string>> {
  const named = new Set<string>();
  const files = [...POINTER_FILES];
  for (const place of POINTER_FOLDERS) files.push(...(await listFiles(root, place)));
  for (const rel of files) {
    const text = await readFile(path.join(root, rel), "utf8").catch(() => "");
    for (const [match] of text.matchAll(NAMED)) named.add(match);
  }
  return named;
}

const LEDGER_REL = `${OLD_ROOT}/agent-kit.managed-hashes.json`;

/** The paths in the ledger; null when it is there and cannot be parsed. */
async function ledgerKeys(root: string): Promise<string[] | null> {
  const raw = await readFile(path.join(root, LEDGER_REL), "utf8").catch(() => null);
  if (raw === null) return [];
  try {
    return Object.keys((JSON.parse(raw) as { hashes?: object }).hashes ?? {});
  } catch {
    return null;
  }
}

/** `path` to `mode sha` for the tracked files of `.cursor/`; empty without Git. */
export async function indexEntries(root: string, rel: string): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  for (const line of await gitLines(root, ["ls-files", "-s", "-z", "--", rel])) {
    const tab = line.indexOf("\t"); // The first one; a file name can hold others.
    const [mode, sha, stage] = line.slice(0, tab).split(" ");
    if (stage === "0") entries.set(line.slice(tab + 1), `${mode} ${sha}`);
  }
  return entries;
}

/** The files below `rel` that Git was told not to compare with the working tree. */
export async function indexFlags(root: string, rel: string): Promise<Map<string, IndexFlag[]>> {
  const flags = new Map<string, IndexFlag[]>();
  for (const line of await gitLines(root, ["ls-files", "-v", "-z", "--", rel])) {
    const tag = line.slice(0, 1);
    const found: IndexFlag[] = [];
    if (tag.toUpperCase() === "S") found.push("skip-worktree");
    if (tag !== tag.toUpperCase()) found.push("assume-unchanged");
    if (found.length > 0) flags.set(line.slice(2), found);
  }
  return flags;
}

/** Ignored paths of `paths`, each with true when a committed `.gitignore` says so. */
async function ignoredPaths(root: string, paths: Iterable<string>): Promise<Map<string, boolean>> {
  const list = [...paths];
  const ignored = new Map<string, boolean>();
  if (list.length === 0) return ignored;
  const { stdout } = await git(
    root,
    ["check-ignore", "-v", "-z", "--stdin"],
    `${list.join("\0")}\0`,
  );
  const fields = stdout.split("\0");
  for (let n = 0; n + 3 < fields.length; n += 4) {
    const [source, , pattern, rel] = fields.slice(n, n + 4) as [string, string, string, string];
    // The move writes this file again: what an interrupted run put there does not count.
    if (pattern.startsWith("!") || source.endsWith(`${NEW_ROOT}/.gitignore`)) continue;
    ignored.set(rel, !path.isAbsolute(source) && path.posix.basename(source) === ".gitignore");
  }
  return ignored;
}

const ignoreLine = (rel: string) =>
  rel
    .replace(/[\\*?[\]]/g, "\\$&")
    .replace(/ $/, "\\ ")
    .replace(/[\r\n]/g, "?");

/**
 * Exact lines for the ignored files that `lines` and the rules of the repository would show as
 * untracked in the new folder: one line for a folder that was ignored as a whole. A name that
 * only this clone or this user ignored goes to `exclude`, which nobody commits.
 */
async function exactIgnoreLines(
  root: string,
  moves: readonly Move[],
  lines: readonly string[],
): Promise<{ ignore: string[]; exclude: string[] }> {
  const covered = (to: string) =>
    lines.some((line) =>
      line.endsWith("/") ? to.startsWith(NEW_ROOT + line) : to === NEW_ROOT + line,
    );
  const untracked = lines.includes("*")
    ? []
    : moves.filter((move) => !move.index && !covered(move.to));
  const before = await ignoredPaths(
    root,
    untracked.map((move) => move.from),
  );
  const after = await ignoredPaths(
    root,
    untracked.map((move) => move.to),
  );
  const open = untracked.filter((move) => before.has(move.from) && !after.has(move.to));

  /** The folders above a file, highest first, whose names the move keeps. */
  const foldersOf = ({ from, to }: Move) => {
    const folders: Array<{ from: string; to: string }> = [];
    for (let at = from.indexOf("/"); at !== -1; at = from.indexOf("/", at + 1)) {
      const rest = from.slice(at);
      const folder = to.slice(0, -rest.length);
      if (to.endsWith(rest) && folder.startsWith(`${NEW_ROOT}/`)) {
        folders.push({ from: from.slice(0, at), to: folder });
      }
    }
    return folders;
  };
  const whole = await ignoredPaths(
    root,
    new Set(open.flatMap((move) => foldersOf(move).map((folder) => folder.from))),
  );
  const { stdout } = await git(root, ["rev-parse", "--show-prefix"]);
  const prefix = stdout.replace(/\n$/, "");
  const found = { ignore: new Set<string>(), exclude: new Set<string>() };
  for (const move of open) {
    const folder = foldersOf(move).find(({ from }) => whole.has(from));
    const committed = folder ? whole.get(folder.from) : before.get(move.from);
    const target = folder ? `${folder.to}/` : move.to;
    if (committed) found.ignore.add(ignoreLine(target.slice(NEW_ROOT.length)));
    else found.exclude.add(ignoreLine(`/${prefix}${target}`));
  }
  return { ignore: [...found.ignore], exclude: [...found.exclude] };
}

/** Why a sparse checkout would hide moved files, or null. */
async function sparseBlocker(root: string): Promise<string | null> {
  const { stdout } = await git(root, ["config", "--bool", "core.sparseCheckout"]);
  if (stdout.trim() !== "true") return null;
  const top = (await git(root, ["rev-parse", "--show-toplevel"])).stdout.replace(/\n$/, "");
  const prefix = (await git(root, ["rev-parse", "--show-prefix"])).stdout.replace(/\n$/, "");
  // Below a subfolder: a cone always holds the files directly in the parents of its folders.
  const probes = [OLD_ROOT, NEW_ROOT].map((folder) => `${prefix}${folder}/mission-kit-probe/x`);
  const rules = await git(top, ["sparse-checkout", "check-rules", "-z"], `${probes.join("\0")}\0`);
  const inside = new Set(rules.stdout.split("\0"));
  if (probes.every((probe) => inside.has(probe))) return null;
  return `the sparse checkout does not hold both folders, so Git would remove moved files from the working tree: run git sparse-checkout add ${OLD_ROOT} ${NEW_ROOT} (it needs Git 2.41 or later)`;
}

/**
 * Folders that belong to another Git checkout: a linked worktree or a submodule. Both sides hold
 * the path of the other, so a file by file move breaks them.
 */
async function linkedCheckouts(root: string, files: readonly string[]): Promise<string[]> {
  const folders: string[] = [];
  for (const rel of files) {
    if (!rel.endsWith("/.git")) continue;
    if ((await lstat(path.join(root, rel))).isFile()) folders.push(path.posix.dirname(rel));
  }
  return folders;
}

async function isIgnored(root: string, rel: string): Promise<boolean> {
  return (await git(root, ["check-ignore", "-q", "--no-index", rel])).code === 0;
}

/**
 * The ignore lines that keep each path as it was: tracked, untracked or ignored. Probed with a
 * file name that does not exist, so the answer is about the folder and not about one file.
 */
async function ignoreLines(root: string, tracked: ReadonlyMap<string, string>): Promise<string[]> {
  if (await isIgnored(root, `${OLD_ROOT}/mission-kit-probe`)) return ["*"];
  const lines = ["/local/"];
  const contract: Array<[string, string]> = [
    ["HANDOFF.md", `${OLD_ROOT}/HANDOFF.md`],
    ...["plans", "memory", "context", "gate-exit", "skills/domain"].map((dir): [string, string] => [
      `${dir}/`,
      `${OLD_ROOT}/${dir}/mission-kit-probe.md`,
    ]),
    ["config.json", `${OLD_ROOT}/context/config.json`],
    ["project-context.md", `${OLD_ROOT}/project-context.md`],
    ["profile.json", `${OLD_ROOT}/agent-kit.config.json`],
    ["manifest.json", `${OLD_ROOT}/agent-kit.json`],
    ["managed-hashes.json", `${OLD_ROOT}/agent-kit.managed-hashes.json`],
  ];
  for (const [line, probe] of contract) {
    if (!tracked.has(probe) && (await isIgnored(root, probe))) lines.push(`/${line}`);
  }
  return lines;
}

/** States of the repository in which moving files would lose or mix something. */
async function repositoryBlockers(root: string): Promise<string[]> {
  const blockers: string[] = [];
  for (const rel of [OLD_ROOT, NEW_ROOT]) {
    const info = await lstat(path.join(root, rel)).catch(() => null);
    if (info?.isSymbolicLink()) blockers.push(`${rel} is a symlink`);
  }
  if (await exists(path.join(root, NEW_ROOT, "manifest.json"))) {
    const both = await exists(path.join(root, OLD_ROOT, "agent-kit.json"));
    blockers.push(
      `${NEW_ROOT}/manifest.json exists: this repository ${both ? "has both layouts" : "is on the 7 layout already"}`,
    );
  }
  const gitDir = (await git(root, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
  if (gitDir) {
    const states: Array<[string, string]> = [
      ["index.lock", "another Git command is running (index.lock)"],
      ["MERGE_HEAD", "a merge is not finished"],
      ["CHERRY_PICK_HEAD", "a cherry-pick is not finished"],
      ["REVERT_HEAD", "a revert is not finished"],
      ["rebase-merge", "a rebase is not finished"],
      ["rebase-apply", "a rebase is not finished"],
    ];
    for (const [file, reason] of states) {
      if (await exists(path.join(gitDir, file))) blockers.push(reason);
    }
  }
  return blockers;
}

/**
 * @param kitFiles 6.x paths of the files the kit ships for this manifest. In the folders that
 *   people share with the kit, only these, the ledger's and the ones a pointer names move.
 */
export async function planMigration(
  root: string,
  kitFiles: ReadonlySet<string> = new Set(),
): Promise<MigrationPlan> {
  const blockers = await repositoryBlockers(root);
  const tracked = await indexEntries(root, OLD_ROOT);
  const plan: MigrationPlan = {
    moves: [],
    stays: [],
    pointers: [],
    blockers,
    ignore: [],
    exclude: [],
    trackedLocal: [],
  };
  if (blockers.length > 0) return plan;

  const keys = await ledgerKeys(root);
  if (keys === null) blockers.push(`${LEDGER_REL} is not valid JSON: correct it, or delete it`);
  const ledger = new Set(keys);
  const flags = await indexFlags(root, OLD_ROOT);
  const shipped = new Set([...kitFiles, ...ledger]);
  const known = new Set([...shipped, ...(await pointedAt(root))]);
  const target7 = (from: string) => {
    const mapped = from === HOOKS_JSON_REL ? null : mapOldPath(from);
    return mapped && (!SHARED_KEYS.has(mapped.key) || known.has(from)) ? mapped : null;
  };
  const files = await listFiles(root, OLD_ROOT);
  const checkouts = await linkedCheckouts(root, files);
  for (const [rel, entry] of tracked) {
    if (entry.startsWith("160000 ") && target7(rel) && !checkouts.includes(rel)) {
      checkouts.push(rel);
    }
  }
  const broken = new Set<string>();
  const sparse = await sparseBlocker(root);
  if (sparse) blockers.push(sparse);
  const absent = [...flags.keys()].filter((rel) => target7(rel) && !files.includes(rel));
  const [first] = absent;
  if (first && !sparse) {
    const more = absent.length > 1 ? ` (and ${absent.length - 1} more)` : "";
    const commands = (flags.get(first) ?? []).map(
      (flag) => `git update-index --no-${flag} ${first}`,
    );
    blockers.push(
      `${first}${more} is not in the working tree and Git was told not to look: run ${commands.join(" and ")}, then restore the file or commit its removal`,
    );
  }
  for (const from of files) {
    const mapped = target7(from);
    if (!mapped) {
      plan.stays.push(from);
      continue;
    }
    const checkout = checkouts.find((folder) => from.startsWith(`${folder}/`));
    if (checkout) {
      broken.add(checkout);
      continue;
    }
    const info = await lstat(path.join(root, from));
    if (info.isSymbolicLink() && mapped.group !== "local") {
      blockers.push(
        `${from} is a symlink: replace it with the file, or move it out of ${OLD_ROOT}`,
      );
      continue;
    }
    if (!info.isFile() && !info.isSymbolicLink()) continue; // A socket or pipe has no content.
    const sha256 = await hashFile(path.join(root, from));
    const target = path.join(root, mapped.to);
    if ((await exists(target)) && (await hashFile(target)) !== sha256) {
      blockers.push(`${from} and ${mapped.to} both exist with different content`);
    }
    const index = tracked.get(from);
    if (index && mapped.group === "local") plan.trackedLocal.push(from);
    const flagged = index && flags.get(from);
    plan.moves.push({
      from,
      ...mapped,
      sha256,
      ...(index ? { index } : {}),
      ...(flagged ? { flags: flagged } : {}),
      ...(SHARED_KEYS.has(mapped.key) && !shipped.has(from) ? { own: true as const } : {}),
    });
  }
  for (const rel of checkouts) if (target7(rel)) broken.add(rel);
  for (const folder of [...broken].sort()) {
    blockers.push(
      `${folder} is a linked worktree or a submodule, which a move breaks: remove it, or put it outside ${OLD_ROOT}/ with git worktree move`,
    );
  }
  plan.pointers = await pointerFiles(root, ledger);
  plan.ignore = await ignoreLines(root, tracked);
  const exact = await exactIgnoreLines(root, plan.moves, plan.ignore);
  plan.ignore.push(...exact.ignore);
  plan.exclude = exact.exclude;
  return plan;
}
