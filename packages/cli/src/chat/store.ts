import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { acquireDirLock } from "../utils/dir-lock.js";
import { KIT_PATHS } from "../utils/kit-paths.js";

/**
 * Files of the group chat (ADR 2026-12-24_group-chat-semantics, points 1, 2 and 11), in the
 * main checkout:
 *
 *   .gitignore                `*`: the store is ignored by git whatever the repository ignores
 *   groups/<group>.ndjson     append-only: create, join and leave events, and the messages
 *   inbox/<session>.ndjson    append-only: references to messages delivered once to a non-member
 *   cursors/<session>.json    what the session has read; also marks a session that ever joined
 *
 * `<session>` is a digest of the session id. Message text exists in the group file only, so
 * deleting that file deletes the group. Every entry must be a regular file or folder: a link is
 * refused, never followed.
 */
export const CHAT_RELDIR = KIT_PATHS.local.chat;
/** A group file larger than this takes no more messages and is not read. */
export const CHAT_FILE_MAX_BYTES = 8 * 1024 * 1024;

const LOCK_TIMEOUT_MS = 10_000;
const GROUP_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** The form `agent-kit owner` takes; `<plan>:<to-do>` claim tags fit it. */
const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
/** Undefined on Windows, where the `lstat` check is the only one. */
const NO_FOLLOW = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** An operator-facing one-line failure. */
export class ChatError extends Error {}

export function isGroupName(name: string): boolean {
  return GROUP_RE.test(name);
}

export function isSessionId(id: string): boolean {
  return SESSION_RE.test(id);
}

export function chatDir(root: string): string {
  return path.join(root, CHAT_RELDIR);
}

export function groupFile(root: string, group: string): string {
  if (!isGroupName(group)) {
    throw new ChatError(
      "A group name takes 1 to 40 lower-case letters, digits and `-`, and starts with a letter or digit.",
    );
  }
  return path.join(chatDir(root), "groups", `${group}.ndjson`);
}

function sessionKey(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
}

export function inboxFile(root: string, sessionId: string): string {
  return path.join(chatDir(root), "inbox", `${sessionKey(sessionId)}.ndjson`);
}

export function cursorFile(root: string, sessionId: string): string {
  return path.join(chatDir(root), "cursors", `${sessionKey(sessionId)}.json`);
}

/** Whether `target` exists; throws when it is anything but the expected plain entry. */
export async function checkEntry(target: string, kind: "file" | "folder"): Promise<boolean> {
  let stat: Awaited<ReturnType<typeof lstat>>;
  try {
    stat = await lstat(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
  if (kind === "file" ? stat.isFile() : stat.isDirectory()) return true;
  throw new ChatError(`Refused: ${target} is not a regular ${kind} (a link is not followed).`);
}

/** Check the store folder and the folder of `file` inside it. False when one is missing. */
async function checkParents(file: string): Promise<boolean> {
  const folder = path.dirname(file);
  return (await checkEntry(path.dirname(folder), "folder")) && (await checkEntry(folder, "folder"));
}

/** Content of a store file, or null when it does not exist. */
export async function readStoreFile(file: string): Promise<string | null> {
  if (!(await checkParents(file)) || !(await checkEntry(file, "file"))) return null;
  const handle = await open(file, constants.O_RDONLY | NO_FOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new ChatError(`Refused: ${file} is not a regular file.`);
    if (stat.size > CHAT_FILE_MAX_BYTES) {
      throw new ChatError(`Refused: ${file} is larger than ${CHAT_FILE_MAX_BYTES} bytes.`);
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/** Names of the group files, sorted. Files with another name are not groups. */
export async function listGroupNames(root: string): Promise<string[]> {
  const folder = path.join(chatDir(root), "groups");
  if (!(await checkParents(path.join(folder, "x")))) return [];
  return (await readdir(folder))
    .filter((name) => name.endsWith(".ndjson"))
    .map((name) => name.slice(0, -".ndjson".length))
    .filter(isGroupName)
    .sort();
}

async function endsMidLine(handle: FileHandle, size: number): Promise<boolean> {
  if (size === 0) return false;
  const last = Buffer.alloc(1);
  await handle.read(last, 0, 1, size - 1);
  return last[0] !== 0x0a;
}

/** Append JSON lines in one write. Call inside {@link withStoreLock}. */
export async function appendLines(file: string, records: readonly object[]): Promise<void> {
  await checkEntry(file, "file");
  const text = records.map((r) => `${JSON.stringify(r)}\n`).join("");
  const flags = constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | NO_FOLLOW;
  const handle = await open(file, flags, 0o600);
  try {
    const { size } = await handle.stat();
    if (size + Buffer.byteLength(text) >= CHAT_FILE_MAX_BYTES) {
      throw new ChatError(
        `${path.basename(file)} is full (${CHAT_FILE_MAX_BYTES} bytes): create another group. Nothing was written.`,
      );
    }
    // A writer that died in the middle of a line must not damage this one.
    await handle.appendFile((await endsMidLine(handle, size)) ? `\n${text}` : text, "utf8");
  } finally {
    await handle.close();
  }
}

/** Replace a store file through a temporary one. Call inside {@link withStoreLock}. */
export async function replaceStoreFile(file: string, text: string): Promise<void> {
  await checkEntry(file, "file");
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, text, { flag: "wx", mode: 0o600 });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

async function ensureStore(root: string): Promise<void> {
  const dir = chatDir(root);
  await mkdir(path.dirname(dir), { recursive: true });
  for (const folder of [dir, ...["groups", "inbox", "cursors"].map((n) => path.join(dir, n))]) {
    if (!(await checkEntry(folder, "folder"))) {
      await mkdir(folder, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
        // Another session created it first.
        if (err.code !== "EEXIST") throw err;
      });
      await checkEntry(folder, "folder");
    }
    await chmod(folder, 0o700);
  }
  await writeFile(path.join(dir, ".gitignore"), "*\n", { flag: "wx", mode: 0o600 }).catch(
    (err: NodeJS.ErrnoException) => {
      if (err.code !== "EEXIST") throw err;
    },
  );
}

/** Run a write with the store's folders in place and no other writer. */
export async function withStoreLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  await ensureStore(root);
  const release = await acquireDirLock(path.join(chatDir(root), ".store"), {
    timeoutMs: LOCK_TIMEOUT_MS,
    timeoutMessage: () => `Timed out waiting for the group chat lock (${CHAT_RELDIR}/.store.lock).`,
  });
  try {
    return await fn();
  } finally {
    await release();
  }
}
