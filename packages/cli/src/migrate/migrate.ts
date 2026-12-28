/**
 * The migration of a 6.x repository to the 7 layout (ADR
 * 2026-12-22_neutral-layout-missionkit-folder, points 1 and 4a).
 *
 * Order: copy (`local/backups/migration-<stamp>/`), journal, moves, Git index, texts the kit
 * wrote, check, journal away. Every step can run twice, so an interrupted run is resumed by
 * running it again, and `rollbackMigration` puts everything back, before or after the end.
 *
 * Texts: only what the kit wrote is changed. Plans and memory are moved byte for byte; in
 * HANDOFF only the paths of moved plans change.
 */
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { isProcessRunning, replaceFile } from "../utils/fs.js";
import { exists, git } from "./git.js";
import { mapNewPath, mapOldPath, mapPathsInText, NEW_ROOT, OLD_ROOT } from "./mapping.js";
import {
  HOOKS_JSON_REL,
  hashFile,
  type IndexFlag,
  indexEntries,
  indexFlags,
  listFiles,
  type Move,
  planMigration,
} from "./plan.js";

export const JOURNAL_REL = `${NEW_ROOT}/local/migration.json`;
const IGNORE_REL = `${NEW_ROOT}/.gitignore`;
const BACKUPS_REL = `${NEW_ROOT}/local/backups`;
/** The journal of a finished migration, kept in its backup folder. */
const DONE_NAME = "migration.json";

export interface MigrationJournal {
  schemaVersion: 1;
  /** The folder that is complete while the journal exists. */
  active: typeof OLD_ROOT | typeof NEW_ROOT;
  /** Folder with the copies, from the repository root. */
  backup: string;
  moves: Move[];
  /** Files of the user that stay in the old folder. */
  stays: string[];
  /** Files outside the moves that are changed or created: `created` ones have no copy. */
  edits: Array<{ path: string; created: boolean }>;
  ignore: string[];
  /** Lines this move adds to the clone's exclude file. */
  exclude?: string[];
  /** `rollbackMigration` started: only it can finish. */
  undo?: true;
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationError";
    this.stack = message;
  }
}

/** A step of the run, for tests that stop it there. */
export type MigrationStep = "backup" | "journal" | "move" | "index" | "texts" | "done";

export interface MigrateOptions {
  kitFiles?: ReadonlySet<string>;
  /** Folder name of the copy; default: the time. */
  stamp?: string;
  /** Test seam: called after each step, and after each single move. */
  onStep?: (step: MigrationStep) => void;
}

export interface MigrationResult {
  moved: Move[];
  stays: string[];
  /** Files outside the kit folder that were changed or could be. */
  pointers: string[];
  backup: string;
  resumed: boolean;
  /** Files written to the old folder while the move was not finished; they are still there. */
  late: string[];
}

async function writeAtomic(abs: string, text: string | Uint8Array, mode?: number): Promise<void> {
  await mkdir(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.tmp`;
  try {
    // With its mode from the start: a copy of a private file is private too.
    await writeFile(tmp, text, mode === undefined ? {} : { mode });
    if (mode !== undefined) await chmod(tmp, mode);
    await rename(tmp, abs);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/** Remove what `writeAtomic` left beside these files in a run that was killed. */
async function removeStaleTemps(root: string, journal: MigrationJournal): Promise<void> {
  const written = new Set([
    JOURNAL_REL,
    ...journal.edits.map((edit) => edit.path),
    ...journal.moves.filter((move) => REWRITTEN.has(move.key)).map((move) => move.to),
  ]);
  for (const folder of new Set([...written].map((rel) => path.posix.dirname(rel)))) {
    for (const name of await readdir(path.join(root, folder)).catch(() => [])) {
      const [, base, pid] = /^(.+)\.(\d+)\.tmp$/.exec(name) ?? [];
      if (!base || !written.has(path.posix.join(folder, base)) || isProcessRunning(Number(pid)))
        continue;
      await rm(path.join(root, folder, name), { force: true });
    }
  }
}

/** A folder of copies, ignored by Git wherever it is: a copy can hold a secret. */
const ignoreBackup = (root: string, backup: string) =>
  writeAtomic(path.join(root, backup, ".gitignore"), "*\n");

/** Replace the content and keep the mode. */
async function rewrite(abs: string, change: (text: string) => string): Promise<void> {
  const bytes = await readFile(abs).catch(() => null);
  if (bytes === null) return;
  // A file in an old one-byte encoding: read as UTF-8 it would come back damaged.
  const encoding = Buffer.from(bytes.toString("utf8")).equals(bytes) ? "utf8" : "latin1";
  const before = bytes.toString(encoding);
  const after = change(before);
  if (after === before) return;
  const { mode } = await stat(abs);
  await writeAtomic(abs, Buffer.from(after, encoding), mode);
}

async function copyInto(root: string, rel: string, backup: string): Promise<void> {
  const target = path.join(root, backup, "files", rel);
  if (await exists(target)) return;
  await mkdir(path.dirname(target), { recursive: true });
  await copyFile(path.join(root, rel), `${target}.tmp`);
  await chmod(`${target}.tmp`, (await stat(path.join(root, rel))).mode);
  await rename(`${target}.tmp`, target);
}

export async function readJournal(root: string): Promise<MigrationJournal | null> {
  const text = await readFile(path.join(root, JOURNAL_REL), "utf8").catch(() => null);
  if (text === null) return null;
  try {
    const journal = JSON.parse(text) as MigrationJournal;
    if (journal.schemaVersion === 1 && Array.isArray(journal.moves)) return journal;
  } catch {
    // Reported below.
  }
  throw new MigrationError(
    `${JOURNAL_REL} cannot be read. The copies of the files are in ${BACKUPS_REL}/.`,
  );
}

const saveJournal = (root: string, journal: MigrationJournal) =>
  writeAtomic(path.join(root, JOURNAL_REL), `${JSON.stringify(journal, null, 2)}\n`);

/** Move one file, or find it moved by an earlier run. */
async function moveFile(root: string, move: Move): Promise<void> {
  const { from, to, group, sha256 } = move;
  const [a, b] = [path.join(root, from), path.join(root, to)];
  if (!(await exists(a))) {
    if (await exists(b)) return;
    throw new MigrationError(`${from} is gone and ${to} does not exist.`);
  }
  if (await exists(b)) {
    if ((await hashFile(b)) !== (await hashFile(a))) {
      throw new MigrationError(`${from} and ${to} both exist with different content.`);
    }
    await rm(a);
    return;
  }
  // Local state may change at any moment; it has no copy to compare with either.
  if (group !== "local" && (await hashFile(a)) !== sha256) {
    throw new MigrationError(`${from} changed while the migration ran.`);
  }
  await mkdir(path.dirname(b), { recursive: true });
  await rename(a, b);
}

/** Remove the folders the moves left empty, and `root/rel` itself. */
async function removeEmptyFolders(root: string, rel: string): Promise<void> {
  const abs = path.join(root, rel);
  const entries = await readdir(abs, { withFileTypes: true }).catch(() => null);
  if (!entries) return;
  for (const entry of entries) {
    if (entry.isDirectory()) await removeEmptyFolders(root, `${rel}/${entry.name}`);
  }
  await rmdir(abs).catch(() => {}); // Not empty: it holds the user's files.
}

/** Rename in the Git index alone, so staged and unstaged changes stay what they are. */
async function renameInIndex(
  root: string,
  entries: Array<{ from: string; to: string; index: string; flags?: readonly IndexFlag[] }>,
): Promise<void> {
  if (entries.length === 0) return;
  const zero = "0".repeat((entries[0]?.index.split(" ")[1] ?? "").length || 40);
  const records = entries.flatMap(({ from, to, index }) => [
    `0 ${zero}\t${from}`,
    `${index}\t${to}`,
  ]);
  const { code } = await git(
    root,
    ["update-index", "-z", "--index-info"],
    `${records.join("\0")}\0`,
  );
  if (code !== 0) throw new MigrationError("Git did not accept the new paths (update-index).");
  for (const flag of ["skip-worktree", "assume-unchanged"] as const) {
    const paths = entries.filter((entry) => entry.flags?.includes(flag)).map((entry) => entry.to);
    if (paths.length === 0) continue;
    const set = await git(
      root,
      ["update-index", `--${flag}`, "-z", "--stdin"],
      `${paths.join("\0")}\0`,
    );
    if (set.code !== 0) throw new MigrationError(`Git did not set ${flag} on the new paths.`);
  }
}

/**
 * Add lines to the clone's own exclude file; every other byte stays. An undo leaves them: all
 * worktrees of the clone share the file, and another one can still need them.
 */
async function addExcludes(root: string, add: readonly string[]): Promise<void> {
  if (add.length === 0) return;
  const { code, stdout } = await git(root, ["rev-parse", "--git-path", "info/exclude"]);
  if (code !== 0) return;
  const file = path.resolve(root, stdout.replace(/\n$/, ""));
  const text = (await readFile(file).catch(() => Buffer.alloc(0))).toString("latin1");
  const lines = text.split("\n");
  const missing = add
    .map((line) => Buffer.from(line).toString("latin1"))
    .filter((line) => !lines.includes(line));
  if (missing.length === 0) return;
  const start = text === "" || text.endsWith("\n") ? text : `${text}\n`;
  await mkdir(path.dirname(file), { recursive: true });
  await replaceFile(file, Buffer.from(`${start}${missing.join("\n")}\n`, "latin1"));
}

/** The permission rows in `settings` that the kit did not write and that name its folder. */
export function userPermissionRows(settings: string, ledger: string | null): string[] {
  try {
    const { permissions = {} } = JSON.parse(settings) as { permissions?: Record<string, unknown> };
    const written = JSON.parse(ledger ?? "{}") as Record<string, unknown>;
    const kit = new Set([written.denyRowsWritten, written.allowRowsWritten].flat());
    return Object.values(permissions)
      .flat()
      .filter((row): row is string => typeof row === "string" && !kit.has(row))
      .filter((row) => mapPathsInText(row, "new") !== row);
  } catch {
    return [];
  }
}

/** Map the paths in `text`, except in the quoted JSON strings `rows`. */
function mapOutside(text: string, rows: readonly string[], map: (part: string) => string): string {
  const [row, ...rest] = rows;
  if (row === undefined) return map(text);
  const quoted = JSON.stringify(row);
  return text
    .split(quoted)
    .map((part) => mapOutside(part, rest, map))
    .join(quoted);
}

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** Manifest, ledgers, pointers, hook commands and the plan paths in HANDOFF. */
async function rewriteTexts(root: string, journal: MigrationJournal): Promise<void> {
  const keep = new Set([...journal.stays, HOOKS_JSON_REL]);
  const toNew = (text: string) => mapPathsInText(text, "new", keep);
  const copyOf = (rel: string) =>
    readFile(path.join(root, journal.backup, "files", rel), "utf8").catch(() => null);
  const mapKeyed = (path: string) => mapOldPath(path)?.to ?? path;
  await rewrite(path.join(root, NEW_ROOT, "manifest.json"), (text) => {
    const manifest = JSON.parse(text) as {
      protected?: string[];
      overrides?: Array<Record<string, string>>;
      personalization?: { resultPath?: string };
    };
    if (manifest.protected) manifest.protected = manifest.protected.map(mapKeyed);
    for (const override of manifest.overrides ?? []) {
      for (const key of ["path", "replaces"]) {
        if (override[key]) override[key] = mapKeyed(override[key]);
      }
    }
    if (manifest.personalization?.resultPath) {
      manifest.personalization.resultPath = mapKeyed(manifest.personalization.resultPath);
    }
    return `${JSON.stringify(manifest, null, 2)}\n`;
  });

  // A pointer nobody edited gets its new hash too, or the next update takes it for an edit.
  const ledgerAbs = path.join(root, NEW_ROOT, "managed-hashes.json");
  const ledger = JSON.parse(
    await readFile(ledgerAbs, "utf8").catch(() => '{"schemaVersion":1,"hashes":{}}'),
  ) as { hashes: Record<string, string> };
  const hashes = Object.fromEntries(
    Object.entries(ledger.hashes).map(([key, value]) => [mapKeyed(key), value]),
  );
  const settingsLedger = await copyOf(`${OLD_ROOT}/agent-kit.claude-settings.json`);
  for (const { path: rel } of journal.edits) {
    if (rel === IGNORE_REL) continue;
    const original = await copyOf(rel);
    const rows =
      rel === ".claude/settings.json" ? userPermissionRows(original ?? "", settingsLedger) : [];
    await rewrite(path.join(root, rel), (text) => {
      const next = mapOutside(text, rows, toNew);
      // Compared with the copy: in a resumed run the file can hold the new text already.
      if (original !== null && hashes[rel] === sha(original)) hashes[rel] = sha(next);
      return next;
    });
  }
  if (await exists(ledgerAbs)) {
    await rewrite(ledgerAbs, () => `${JSON.stringify({ ...ledger, hashes }, null, 2)}\n`);
  }

  for (const name of ["claude-settings.json", "qwen-settings.json", "codex-hooks.json"]) {
    await rewrite(path.join(root, NEW_ROOT, name), toNew);
  }
  if (journal.moves.some((move) => move.key === "handoff")) {
    await rewrite(path.join(root, NEW_ROOT, "HANDOFF.md"), (text) =>
      text.replaceAll(`${OLD_ROOT}/plans/`, `${NEW_ROOT}/plans/`),
    );
  }
}

/** Keys whose files the migration itself rewrites; all others arrive byte for byte. */
const REWRITTEN = new Set([
  "manifest",
  "managedHashes",
  "claudeSettingsLedger",
  "qwenSettingsLedger",
  "codexHooksLedger",
  "handoff",
]);

/** Every moved file is there with its content, and HANDOFF has the same number of lines. */
async function verify(root: string, journal: MigrationJournal): Promise<void> {
  for (const move of journal.moves) {
    const abs = path.join(root, move.to);
    if (!(await exists(abs))) throw new MigrationError(`${move.to} is missing after the move.`);
    if (move.key === "handoff") {
      const lines = async (file: string) => (await readFile(file, "utf8")).split("\n").length;
      const copy = path.join(root, journal.backup, "files", move.from);
      if ((await lines(abs)) !== (await lines(copy))) {
        throw new MigrationError(`${move.to} does not have the lines of ${move.from}.`);
      }
    } else if (
      move.group !== "local" &&
      !REWRITTEN.has(move.key) &&
      (await hashFile(abs)) !== move.sha256
    ) {
      throw new MigrationError(`${move.to} does not have the content of ${move.from}.`);
    }
  }
}

/** Migrate, or finish a migration that stopped. Throws `MigrationError` when a person must act. */
export async function migrateRepository(
  root: string,
  options: MigrateOptions = {},
): Promise<MigrationResult> {
  const step = options.onStep ?? (() => {});
  let journal = await readJournal(root);
  if (journal?.undo) {
    throw new MigrationError(
      "An undo of the move stopped halfway. Finish it: agent-kit update --undo-move",
    );
  }
  const resumed = journal !== null;
  if (!journal) {
    const full = await planMigration(root, options.kitFiles);
    if (full.blockers.length > 0) {
      throw new MigrationError(
        ["Nothing was moved:", ...full.blockers.map((reason) => `  - ${reason}`)].join("\n"),
      );
    }
    const stamp = options.stamp ?? new Date().toISOString().replace(/[:.]/g, "-");
    const backup = `${BACKUPS_REL}/migration-${stamp}`;
    // First of all, so that no copy ever shows as an untracked file.
    const ignoreText = `${full.ignore.join("\n")}\n`;
    // The same text is what a run that stopped before its journal left.
    const hadIgnore =
      (await readFile(path.join(root, IGNORE_REL), "utf8").catch(() => ignoreText)) !== ignoreText;
    await ignoreBackup(root, backup);
    if (hadIgnore) await copyInto(root, IGNORE_REL, backup);
    await writeAtomic(path.join(root, IGNORE_REL), ignoreText);
    // Local state is only renamed: it can be large, and the way back is the same rename.
    for (const { from, group } of full.moves) {
      if (group !== "local") await copyInto(root, from, backup);
    }
    for (const rel of full.pointers) await copyInto(root, rel, backup);
    step("backup");
    journal = {
      schemaVersion: 1,
      active: OLD_ROOT,
      backup,
      moves: full.moves,
      stays: full.stays,
      edits: [
        { path: IGNORE_REL, created: !hadIgnore },
        ...full.pointers.map((rel) => ({ path: rel, created: false })),
      ],
      ignore: full.ignore,
      ...(full.exclude.length > 0 ? { exclude: full.exclude } : {}),
    };
    await saveJournal(root, journal);
    step("journal");
  }
  try {
    return await finishMigration(root, journal, resumed, step);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new MigrationError(
      `${reason}\nThe move is not finished. Run the update again to finish it, or put everything back: agent-kit update --undo-move`,
    );
  }
}

/** Everything after the journal; each step can run twice. */
async function finishMigration(
  root: string,
  journal: MigrationJournal,
  resumed: boolean,
  step: (step: MigrationStep) => void,
): Promise<MigrationResult> {
  if (resumed) await removeStaleTemps(root, journal);
  await addExcludes(root, journal.exclude ?? []);
  for (const move of journal.moves) {
    if (journal.active === NEW_ROOT) break; // Moved, and maybe rewritten since.
    await moveFile(root, move);
    step("move");
  }
  await renameInIndex(
    root,
    journal.moves.filter((move): move is Move & { index: string } => move.index !== undefined),
  );
  await removeEmptyFolders(root, OLD_ROOT);
  step("index");
  journal.active = NEW_ROOT;
  await saveJournal(root, journal);
  await rewriteTexts(root, journal);
  step("texts");
  await verify(root, journal);
  await writeAtomic(
    path.join(root, journal.backup, DONE_NAME),
    `${JSON.stringify(journal, null, 2)}\n`,
  );
  await rm(path.join(root, JOURNAL_REL));
  step("done");
  const expected = new Set(journal.stays);
  const late = resumed
    ? (await listFiles(root, OLD_ROOT)).filter((rel) => !expected.has(rel) && mapOldPath(rel))
    : [];
  return {
    late,
    moved: journal.moves,
    stays: journal.stays,
    pointers: journal.edits.map((edit) => edit.path),
    backup: journal.backup,
    resumed,
  };
}

/** The journal to roll back: the open one, else the one of the last finished migration. */
async function lastJournal(root: string): Promise<MigrationJournal | null> {
  const open = await readJournal(root);
  if (open) return open;
  const folders = (await readdir(path.join(root, BACKUPS_REL)).catch(() => []))
    .filter((name) => name.startsWith("migration-"))
    .sort();
  for (const name of folders.reverse()) {
    const text = await readFile(path.join(root, BACKUPS_REL, name, DONE_NAME), "utf8").catch(
      () => null,
    );
    if (text) return JSON.parse(text) as MigrationJournal;
  }
  return null;
}

/**
 * Put the repository back on the 6.x layout. Documents (plans, memory, HANDOFF, context) and
 * local state go back with what they hold now, so work done since the migration is kept. Files
 * of the kit, the manifest and the ledgers come from the copy. When a path has two versions, the
 * other one goes to `replaced/` in the copy folder: it never stops halfway for that. A run that
 * was interrupted is finished by the next one. Returns null when there is nothing to roll back.
 */
export async function rollbackMigration(
  root: string,
): Promise<{ restored: number; backup: string; replaced: string[] } | null> {
  const journal = await lastJournal(root);
  if (!journal) return null;
  // The copies end in the folder where 6.x keeps its backups; an earlier run can have got there.
  const kept = `${OLD_ROOT}/context/backups/${path.basename(journal.backup)}`;
  const held = (await exists(path.join(root, journal.backup))) ? journal.backup : kept;
  const flags = await indexFlags(root, NEW_ROOT);
  for (const rel of flags.keys()) {
    if (await exists(path.join(root, rel))) continue;
    const old = journal.moves.find((move) => move.to === rel)?.from ?? mapNewPath(rel);
    if (old && (await exists(path.join(root, old)))) continue; // An interrupted undo moved it.
    throw new MigrationError(
      `Nothing was undone: ${rel} is tracked and not in the working tree. In a sparse checkout, run git sparse-checkout add ${OLD_ROOT} ${NEW_ROOT}; else restore the file.`,
    );
  }
  await ignoreBackup(root, held);
  await saveJournal(root, { ...journal, undo: true });
  await removeStaleTemps(root, journal);
  const replaced: string[] = [];
  const copyOf = (rel: string) => path.join(root, held, "files", rel);
  const byTarget = new Map(journal.moves.map((move) => [move.to, move]));
  const fromCopy = (move: Move | undefined) =>
    move !== undefined &&
    !move.own &&
    (move.group === "kit" || (REWRITTEN.has(move.key) && move.key !== "handoff"));
  const oldPathOf = (rel: string) => byTarget.get(rel)?.from ?? mapNewPath(rel);

  const index: Array<{ from: string; to: string; index: string; flags?: IndexFlag[] }> = [];
  for (const [rel, entry] of await indexEntries(root, NEW_ROOT)) {
    const move = byTarget.get(rel);
    const to = oldPathOf(rel);
    if (!to) continue;
    const flagged = flags.get(rel);
    index.push({
      from: rel,
      to,
      index: (fromCopy(move) && move?.index) || entry,
      ...(flagged ? { flags: flagged } : {}),
    });
  }

  for (const rel of await listFiles(root, NEW_ROOT)) {
    if (rel === JOURNAL_REL || rel === IGNORE_REL || rel.startsWith(`${journal.backup}/`)) continue;
    const from = oldPathOf(rel);
    if (!from) continue;
    const move = byTarget.get(rel);
    const [current, target] = [path.join(root, rel), path.join(root, from)];
    await mkdir(path.dirname(target), { recursive: true });
    const setAside = async (abs: string, name: string) => {
      const aside = path.join(root, held, "replaced", name);
      await mkdir(path.dirname(aside), { recursive: true });
      await rename(abs, aside);
      replaced.push(name);
    };
    if (fromCopy(move)) {
      const original = await hashFile(copyOf(from));
      const same = (await hashFile(current)) === original;
      if ((await exists(target)) && (await hashFile(target)) !== original) {
        await setAside(target, from); // Written there since the move.
      }
      await copyFile(copyOf(from), target);
      if (same) await rm(current);
      else await setAside(current, rel);
    } else if (!(await exists(target))) {
      await rename(current, target);
    } else if ((await hashFile(target)) === (await hashFile(current))) {
      await rm(current);
    } else if (mapOldPath(from)?.group === "kit" && !move?.own) {
      await setAside(current, rel); // The 7 version of a file that never left the old folder.
    } else {
      await setAside(target, from); // Something wrote there since; the work is in the new folder.
      await rename(current, target);
    }
  }
  // Outside the loop: a run that stopped after the rename does not find HANDOFF in it again.
  await rewrite(path.join(root, OLD_ROOT, "HANDOFF.md"), (text) =>
    text.replaceAll(`${NEW_ROOT}/plans/`, `${OLD_ROOT}/plans/`),
  );
  await renameInIndex(root, index);
  for (const edit of journal.edits) {
    if (edit.created) await rm(path.join(root, edit.path), { force: true });
    else if (edit.path === IGNORE_REL)
      await copyFile(copyOf(edit.path), path.join(root, edit.path));
    else await rewrite(path.join(root, edit.path), (text) => mapPathsInText(text, "old"));
  }
  if (held !== kept) {
    await mkdir(path.dirname(path.join(root, kept)), { recursive: true });
    await rename(path.join(root, held), path.join(root, kept));
  }
  await rm(path.join(root, kept, DONE_NAME), { force: true });
  await rm(path.join(root, JOURNAL_REL), { force: true });
  await removeEmptyFolders(root, NEW_ROOT);
  return { restored: journal.moves.length, backup: kept, replaced };
}
