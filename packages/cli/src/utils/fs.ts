import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import {
  access,
  chmod,
  chown,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function readJson<T>(target: string): Promise<T | null> {
  if (!(await fileExists(target))) return null;
  const raw = await readFile(target, "utf8");
  return JSON.parse(raw) as T;
}

export function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Younger ones can belong to a writer that this machine does not see, in a container. */
const STALE_TEMP_MS = 5_000;

/** Remove the temp files of `target` that a killed `writeByRename` left: same content, same folder. */
async function removeStaleTemps(target: string): Promise<void> {
  const [folder, base] = [path.dirname(target), path.basename(target)];
  for (const name of await readdir(folder).catch(() => [])) {
    if (!name.startsWith(`${base}.`)) continue;
    const pid = /^(\d+)-[0-9a-f-]{36}\.tmp$/.exec(name.slice(base.length + 1))?.[1];
    if (!pid || isProcessRunning(Number(pid))) continue;
    const temp = path.join(folder, name);
    const age = Date.now() - ((await lstat(temp).catch(() => null))?.mtimeMs ?? Date.now());
    if (age > STALE_TEMP_MS) await rm(temp, { force: true });
  }
}

/** Error code of a new file that would give other accounts access than the old one. */
const OTHER_ACCESS = "EPERM";

/**
 * Write a sibling temp file and rename it. `exact`: the mode, whatever the umask is. `like`: the
 * file it replaces, for mode and group.
 */
async function writeByRename(
  target: string,
  data: string | Uint8Array,
  { mode, exact, like }: { mode?: number; exact?: boolean; like?: Stats } = {},
): Promise<void> {
  await removeStaleTemps(target);
  const tmp = `${target}.${process.pid}-${randomUUID()}.tmp`;
  try {
    const initial = like?.mode ?? mode;
    await writeFile(tmp, data, { flag: "wx", ...(initial === undefined ? {} : { mode: initial }) });
    if (like) {
      if ((await accessList(tmp)) !== "no") {
        // From the folder. The file it replaces has none.
        throw Object.assign(new Error("access list on the new file"), { code: OTHER_ACCESS });
      }
      if ((await stat(tmp)).gid !== like.gid) await chown(tmp, like.uid, like.gid);
      await chmod(tmp, like.mode);
    } else if (exact && mode !== undefined) await chmod(tmp, mode);
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/**
 * Write JSON through a new file and a rename, so that a concurrent reader never sees a torn one.
 * A file that is there keeps its mode, group and access list; `replaceFile` says when that means
 * writing in place. A symlink and a file that cannot be written are replaced by a new file.
 */
export async function writeJson(target: string, data: unknown): Promise<void> {
  await ensureDir(path.dirname(target));
  const text = `${JSON.stringify(data, null, 2)}\n`;
  const writable = await access(target, constants.R_OK | constants.W_OK).then(
    () => true,
    () => false,
  );
  if (writable && (await lstat(target)).isFile()) return replaceFile(target, text);
  let mode = (await stat(target).catch(() => null))?.mode;
  // With an access list the group bits are its mask, which the group itself may not have.
  if (mode !== undefined && (await accessList(target)) === "yes") mode &= ~0o070;
  await writeByRename(target, text, { mode, exact: true });
}

/**
 * The folder takes no new file, the group cannot be given, or the file is a mount point (a file
 * mounted into a container). The file itself can still be written.
 */
const CANNOT_REPLACE = new Set(["EACCES", "EPERM", "EBUSY", "EXDEV"]);

/**
 * A rename in the same folder gives the same file: one name, same owner. No name at all: another
 * writer renamed its file over this one just now.
 */
function canBeReplaced(info: Stats): boolean {
  return info.nlink <= 1 && (process.getuid === undefined || info.uid === process.getuid());
}

const LS = process.platform === "darwin" ? "/bin/ls" : "ls";
const ls = (...args: string[]) =>
  execFileAsync(LS, args, { env: { ...process.env, LC_ALL: "C" } }).then(
    ({ stdout }) => stdout,
    () => "",
  );
let lsShowsLists: Promise<boolean> | undefined;

/** GNU, and the Rust coreutils of Ubuntu since 25.10 (0.2.2 and 0.10.0 were checked). */
const LS_WITH_LISTS = /\((?:GNU coreutils|uutils coreutils\) (?!0\.[01]\.))/;

/**
 * Whether the file has an access list. Node does not read them; `ls` marks them with a `+` after
 * the mode. The `ls` of BusyBox (Alpine) has no such mark, so only one that is known to show it
 * can say no. macOS shows `@` for extended attributes, which hides a `+`.
 */
async function accessList(target: string): Promise<"yes" | "no" | "unknown"> {
  if (process.platform === "win32") return "no";
  lsShowsLists ??=
    process.platform === "darwin"
      ? Promise.resolve(true)
      : ls("--version").then((version) => LS_WITH_LISTS.test(version));
  const mark = /^\S{10}(.)/.exec(await ls("-ld", "--", target))?.[1];
  if (mark === "+") return "yes";
  return (await lsShowsLists) && (mark === " " || mark === ".") ? "no" : "unknown";
}

/** Write over the old bytes and cut the rest. Emptying the file first would give its space away. */
async function overwrite(target: string, data: string | Uint8Array): Promise<void> {
  const bytes = typeof data === "string" ? Buffer.from(data) : data;
  const file = await open(target, "r+");
  try {
    await file.writeFile(bytes);
    await file.truncate(bytes.byteLength);
  } finally {
    await file.close();
  }
}

/** Write into the file that is there. When the new content does not fit, the old one goes back. */
async function writeInPlace(target: string, data: string | Uint8Array): Promise<void> {
  const before = await readFile(target);
  try {
    await overwrite(target, data);
  } catch (err) {
    await overwrite(target, before).catch(() => {});
    throw err;
  }
}

/**
 * Write a file whole or not at all: with a full disk or a killed process the old content stays.
 * For files that hold work of the user, which `writeFile` would empty first. The mode is kept,
 * and a symlink stays one (callers check where it leads). A file that cannot be read or written
 * is an error, as with `writeFile`. `mode`: of a new file. A file with a second name, another
 * owner or an access list, which a new file would lose, is written in place, and so is every file
 * where the system does not show access lists: a process killed there can leave it cut.
 */
export async function replaceFile(
  target: string,
  data: string | Uint8Array,
  { mode }: { mode?: number } = {},
): Promise<void> {
  const real = await realpath(target).catch(() => null);
  if (real === null) {
    const dangling = await lstat(target).catch(() => null);
    if (dangling) await writeFile(target, data, mode === undefined ? {} : { mode });
    else await writeByRename(target, data, { mode });
    return;
  }
  await access(real, constants.R_OK | constants.W_OK);
  const info = await stat(real);
  if (canBeReplaced(info) && (await accessList(real)) === "no") {
    try {
      await writeByRename(real, data, { like: info });
      return;
    } catch (err) {
      if (!CANNOT_REPLACE.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
    }
  }
  await writeInPlace(real, data);
}

export async function ensureDir(target: string): Promise<void> {
  await mkdir(target, { recursive: true });
}

export async function listDirectory(rootDir: string): Promise<string[]> {
  return readdir(rootDir);
}
