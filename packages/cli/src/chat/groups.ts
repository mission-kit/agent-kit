import { randomUUID } from "node:crypto";
import { CHAT_TEXT_MAX_BYTES, chatGateSentinel, cleanChatText } from "./message-text.js";
import {
  appendLines,
  ChatError,
  checkEntry,
  cursorFile,
  groupFile,
  inboxFile,
  isSessionId,
  listGroupNames,
  readStoreFile,
  replaceStoreFile,
  withStoreLock,
} from "./store.js";

/**
 * Group chat between the sessions of one repository on one machine
 * (ADR 2026-12-24_group-chat-semantics). A message is data for the session that reads it: it
 * never answers a gate, and nothing here writes HANDOFF, plans, claims or the queue lease.
 */
export const CHAT_SCHEMA_VERSION = 1;
/** Messages one `read` shows, unless `--limit` says otherwise. */
export const CHAT_READ_LIMIT = 50;
/** Text one `read` shows, so a long absence cannot flood the reader's context. */
export const CHAT_READ_MAX_BYTES = 32 * 1024;
export const CHAT_MENTIONS_MAX = 20;

export interface ChatMessage {
  schemaVersion: typeof CHAT_SCHEMA_VERSION;
  id: string;
  group: string;
  at: string;
  /** A label, not proof: any process of the same user can write the file. */
  from: { kind: "app" | "session"; sessionId: string | null; label: string };
  mentions: string[];
  text: string;
}

/** A line of the group file that is not a message. */
interface GroupEvent {
  schemaVersion: typeof CHAT_SCHEMA_VERSION;
  event: "create" | "join" | "leave";
  group: string;
  at: string;
  sessionId?: string;
}

interface Member {
  joinedAt: string;
  /** Index of the first message after the session joined. */
  from: number;
}

interface Group {
  name: string;
  createdAt: string | null;
  members: Map<string, Member>;
  messages: ChatMessage[];
  /** Lines that are neither an event nor a well-formed message. */
  invalidLines: number;
}

interface Cursor {
  /** Last message read, by group. */
  lastRead: Map<string, string>;
  /** One-time deliveries already shown. */
  delivered: Set<string>;
}

export interface ReadItem extends Omit<ChatMessage, "text"> {
  /** Null when the text is withheld. */
  text: string | null;
  /** The gate sentinel found in a message written without the CLI. */
  withheld?: string;
  delivery: "member" | "once";
  addressedToYou: boolean;
}

export interface ReadResult {
  messages: ReadItem[];
  /** Unread messages this call did not show. */
  unread: number;
  /** Groups the session is a member of. */
  groups: string[];
  invalidLines: number;
  /** Groups that could not be read, with the reason. */
  problems: string[];
}

export interface GroupSummary {
  group: string;
  createdAt: string | null;
  messages: number;
  lastMessageAt: string | null;
  members: Array<{ sessionId: string; joinedAt: string; unread: number }>;
}

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function parseLine(line: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" && value.schemaVersion === CHAT_SCHEMA_VERSION
      ? value
      : null;
  } catch {
    return null;
  }
}

/** The file can be written without the CLI: every field is checked, and only known ones are kept. */
function asMessage(value: Record<string, unknown>, group: string): ChatMessage | null {
  const { id, at, from, mentions, text } = value;
  const sender = (from ?? {}) as Record<string, unknown>;
  const { kind, sessionId, label } = sender;
  if (typeof id !== "string" || !UUID_RE.test(id) || value.group !== group) return null;
  if (typeof at !== "string" || !ISO_RE.test(at)) return null;
  if (kind !== "app" && kind !== "session") return null;
  if (sessionId !== null && !(typeof sessionId === "string" && isSessionId(sessionId))) return null;
  if (typeof label !== "string" || typeof text !== "string") return null;
  if (Buffer.byteLength(text) > CHAT_TEXT_MAX_BYTES) return null;
  if (!Array.isArray(mentions) || mentions.length > CHAT_MENTIONS_MAX) return null;
  if (!mentions.every((m) => typeof m === "string" && isSessionId(m))) return null;
  return {
    schemaVersion: CHAT_SCHEMA_VERSION,
    id,
    group,
    at,
    from: { kind, sessionId, label: cleanChatText(label).replace(/\s+/g, " ").slice(0, 60) },
    mentions,
    text,
  };
}

function parseGroup(name: string, content: string): Group {
  const group: Group = {
    name,
    createdAt: null,
    members: new Map(),
    messages: [],
    invalidLines: 0,
  };
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    const value = parseLine(line);
    const at = typeof value?.at === "string" && ISO_RE.test(value.at) ? value.at : null;
    const id = value?.sessionId;
    if (value?.event === "create" && at) {
      group.createdAt ??= at;
    } else if (value?.event === "join" && at && typeof id === "string" && isSessionId(id)) {
      if (!group.members.has(id)) {
        group.members.set(id, { joinedAt: at, from: group.messages.length });
      }
    } else if (value?.event === "leave" && typeof id === "string") {
      group.members.delete(id);
    } else {
      const message = value && !("event" in value) ? asMessage(value, name) : null;
      if (message) group.messages.push(message);
      else group.invalidLines += 1;
    }
  }
  return group;
}

async function loadGroup(root: string, name: string): Promise<Group | null> {
  const content = await readStoreFile(groupFile(root, name));
  return content === null ? null : parseGroup(name, content);
}

async function requireGroup(root: string, name: string): Promise<Group> {
  const group = await loadGroup(root, name);
  if (!group) throw new ChatError(`No group named ${name} in this repository.`);
  return group;
}

/** Every readable group. One damaged or refused file does not hide the others. */
async function loadGroups(root: string): Promise<{ groups: Group[]; problems: string[] }> {
  const groups: Group[] = [];
  const problems: string[] = [];
  for (const name of await listGroupNames(root)) {
    try {
      const group = await loadGroup(root, name);
      if (group) groups.push(group);
    } catch (err) {
      problems.push((err as Error).message);
    }
  }
  return { groups, problems };
}

async function loadCursor(root: string, sessionId: string): Promise<Cursor> {
  const value = parseLine((await readStoreFile(cursorFile(root, sessionId))) ?? "") ?? {};
  const strings = (v: unknown) =>
    Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
  const lastRead = Array.isArray(value.lastRead) ? value.lastRead : [];
  return {
    lastRead: new Map(
      lastRead.map(strings).filter((pair): pair is [string, string] => pair.length === 2),
    ),
    delivered: new Set(strings(value.delivered)),
  };
}

function saveCursor(root: string, sessionId: string, cursor: Cursor): Promise<void> {
  const value = {
    schemaVersion: CHAT_SCHEMA_VERSION,
    sessionId,
    lastRead: [...cursor.lastRead],
    delivered: [...cursor.delivered],
  };
  return replaceStoreFile(cursorFile(root, sessionId), `${JSON.stringify(value)}\n`);
}

/** Messages of the group the member has not read: after it joined, without its own. */
function unreadOf(group: Group, sessionId: string, cursor: Cursor): ChatMessage[] {
  const member = group.members.get(sessionId);
  if (!member) return [];
  const last = cursor.lastRead.get(group.name);
  const read = last ? group.messages.map((m) => m.id).lastIndexOf(last) + 1 : 0;
  return group.messages
    .slice(Math.max(member.from, read))
    .filter((m) => m.from.sessionId !== sessionId);
}

/** Messages delivered once to a session outside their group and not shown yet. */
async function pendingOnce(
  root: string,
  groups: readonly Group[],
  sessionId: string,
  cursor: Cursor,
): Promise<ChatMessage[]> {
  const content = await readStoreFile(inboxFile(root, sessionId));
  if (content === null) return [];
  const pending: ChatMessage[] = [];
  for (const line of content.split("\n")) {
    const ref = parseLine(line);
    if (typeof ref?.id !== "string" || cursor.delivered.has(ref.id)) continue;
    const message = groups
      .find((g) => g.name === ref.group)
      ?.messages.find((m) => m.id === ref.id && m.mentions.includes(sessionId));
    if (message && !pending.includes(message)) pending.push(message);
  }
  return pending;
}

function toItem(message: ChatMessage, sessionId: string, delivery: ReadItem["delivery"]): ReadItem {
  const sentinel = chatGateSentinel(message.text);
  return {
    ...message,
    text: sentinel ? null : cleanChatText(message.text),
    ...(sentinel ? { withheld: sentinel } : {}),
    delivery,
    addressedToYou: message.mentions.includes(sessionId),
  };
}

/** How many of `messages` fit in one read. At least one, so a reader always moves forward. */
function fitting(messages: readonly ChatMessage[], limit: number): number {
  let bytes = 0;
  let count = 0;
  for (const m of messages) {
    bytes += Buffer.byteLength(m.text);
    if (count >= limit || (count > 0 && bytes > CHAT_READ_MAX_BYTES)) break;
    count += 1;
  }
  return count;
}

export async function createGroup(root: string, name: string): Promise<void> {
  const file = groupFile(root, name);
  await withStoreLock(root, async () => {
    if (await checkEntry(file, "file")) throw new ChatError(`Group ${name} already exists.`);
    const event: GroupEvent = {
      schemaVersion: CHAT_SCHEMA_VERSION,
      event: "create",
      group: name,
      at: new Date().toISOString(),
    };
    await appendLines(file, [event]);
  });
}

function checkIds(ids: readonly string[]): string[] {
  for (const id of ids) {
    if (!isSessionId(id)) {
      throw new ChatError(
        `Not a session id: ${JSON.stringify(cleanChatText(id).slice(0, 80))} (letters, digits, \`.\`, \`_\`, \`:\` and \`-\`).`,
      );
    }
  }
  return [...new Set(ids)];
}

function refuseUnknown(
  ids: readonly string[],
  groups: readonly Group[],
  observed: ReadonlySet<string>,
  outcome: string,
): void {
  const unknown = ids.filter((id) => !observed.has(id) && !groups.some((g) => g.members.has(id)));
  if (unknown.length === 0) return;
  throw new ChatError(
    `Unknown session id: ${unknown.join(", ")}. ${outcome} A session is known when it is in a group, holds a path claim or the queue lease, ran a kit hook in the last 48 hours, or has a saved Claude Code chat in this repository.`,
  );
}

function membershipEvents(name: string, event: "join" | "leave", ids: string[]): GroupEvent[] {
  const at = new Date().toISOString();
  return ids.map((sessionId) => ({
    schemaVersion: CHAT_SCHEMA_VERSION,
    event,
    group: name,
    at,
    sessionId,
  }));
}

/** Add sessions, all or none. A session that is already a member keeps its place. */
export async function addMembers(
  root: string,
  name: string,
  sessionIds: readonly string[],
  observed: ReadonlySet<string>,
): Promise<{ added: string[]; already: string[] }> {
  const ids = checkIds(sessionIds);
  await requireGroup(root, name);
  return withStoreLock(root, async () => {
    const group = await requireGroup(root, name);
    refuseUnknown(ids, (await loadGroups(root)).groups, observed, "Nobody was added.");
    const added = ids.filter((id) => !group.members.has(id));
    // The cursor file first: the session-start line looks at groups only when it exists.
    for (const id of added) await saveCursor(root, id, await loadCursor(root, id));
    if (added.length > 0) {
      await appendLines(groupFile(root, name), membershipEvents(name, "join", added));
    }
    return { added, already: ids.filter((id) => !added.includes(id)) };
  });
}

/** Remove sessions, all or none. */
export async function removeMembers(
  root: string,
  name: string,
  sessionIds: readonly string[],
): Promise<{ removed: string[] }> {
  const ids = checkIds(sessionIds);
  await requireGroup(root, name);
  return withStoreLock(root, async () => {
    const group = await requireGroup(root, name);
    const missing = ids.filter((id) => !group.members.has(id));
    if (missing.length > 0) {
      throw new ChatError(`Not in group ${name}: ${missing.join(", ")}. Nobody was removed.`);
    }
    await appendLines(groupFile(root, name), membershipEvents(name, "leave", ids));
    return { removed: ids };
  });
}

export async function listGroups(
  root: string,
): Promise<{ groups: GroupSummary[]; problems: string[] }> {
  const { groups, problems } = await loadGroups(root);
  const cursors = new Map<string, Cursor>();
  for (const id of new Set(groups.flatMap((g) => [...g.members.keys()]))) {
    cursors.set(id, await loadCursor(root, id));
  }
  return {
    groups: groups.map((g) => ({
      group: g.name,
      createdAt: g.createdAt,
      messages: g.messages.length,
      lastMessageAt: g.messages.at(-1)?.at ?? null,
      members: [...g.members].map(([sessionId, m]) => ({
        sessionId,
        joinedAt: m.joinedAt,
        unread: unreadOf(g, sessionId, cursors.get(sessionId) as Cursor).length,
      })),
    })),
    problems,
  };
}

export interface SendInput {
  group: string;
  sessionId: string;
  text: string;
  mentions?: readonly string[];
  /** Session ids the kit has seen here (`observedSessions`). */
  observed: ReadonlySet<string>;
}

export interface SendResult {
  message: ChatMessage;
  /** Mentioned sessions outside the group: each gets this message once. */
  deliveredOnce: string[];
}

/** Store one message, or nothing at all. */
export async function sendMessage(root: string, input: SendInput): Promise<SendResult> {
  const { group: name, sessionId } = input;
  const sentinel = chatGateSentinel(input.text);
  if (sentinel) {
    throw new ChatError(
      `A group message may not have a line that starts with ${sentinel}: (a message never opens or answers a gate). Nothing was sent.`,
    );
  }
  const text = cleanChatText(input.text);
  if (!text.trim()) throw new ChatError("The message is empty. Nothing was sent.");
  const bytes = Buffer.byteLength(text);
  if (bytes > CHAT_TEXT_MAX_BYTES) {
    throw new ChatError(
      `The message has ${bytes} bytes; the limit is ${CHAT_TEXT_MAX_BYTES}. Nothing was sent.`,
    );
  }
  checkIds([sessionId]);
  const mentions = checkIds(input.mentions ?? []);
  if (mentions.length > CHAT_MENTIONS_MAX) {
    throw new ChatError(`A message takes ${CHAT_MENTIONS_MAX} mentions at most. Nothing was sent.`);
  }
  await requireGroup(root, name);
  return withStoreLock(root, async () => {
    const group = await requireGroup(root, name);
    if (!group.members.has(sessionId)) {
      throw new ChatError(
        `Session ${sessionId} is not in group ${name}. Nothing was sent. Add it with \`agent-kit chat groups add ${name} ${sessionId}\`.`,
      );
    }
    refuseUnknown(mentions, (await loadGroups(root)).groups, input.observed, "Nothing was sent.");
    const outside = mentions.filter((id) => !group.members.has(id));
    // A refused inbox file must stop the send before the message is stored.
    for (const id of outside) await readStoreFile(inboxFile(root, id));
    const message: ChatMessage = {
      schemaVersion: CHAT_SCHEMA_VERSION,
      id: randomUUID(),
      group: name,
      at: new Date().toISOString(),
      from: { kind: "session", sessionId, label: `session ${sessionId.slice(0, 8)}` },
      mentions,
      text,
    };
    await appendLines(groupFile(root, name), [message]);
    const { schemaVersion, id, at } = message;
    for (const other of outside) {
      await appendLines(inboxFile(root, other), [{ schemaVersion, group: name, id, at }]);
    }
    return { message, deliveredOnce: outside };
  });
}

export interface ReadInput {
  sessionId: string;
  /** One group; every group of the session when absent. */
  group?: string;
  limit?: number;
}

interface SessionView {
  mine: Group[];
  problems: string[];
  cursor: Cursor;
  once: ChatMessage[];
  unread: ChatMessage[];
}

async function sessionView(root: string, input: ReadInput): Promise<SessionView> {
  const { sessionId, group } = input;
  const { groups, problems } = group
    ? { groups: [await requireGroup(root, group)], problems: [] }
    : await loadGroups(root);
  const cursor = await loadCursor(root, sessionId);
  const mine = groups.filter((g) => g.members.has(sessionId));
  return {
    mine,
    problems,
    cursor,
    once: await pendingOnce(root, groups, sessionId, cursor),
    unread: mine.flatMap((g) => unreadOf(g, sessionId, cursor)),
  };
}

function result(view: SessionView, messages: ReadItem[], unread: number): ReadResult {
  return {
    messages,
    unread,
    groups: view.mine.map((g) => g.name),
    invalidLines: view.mine.reduce((n, g) => n + g.invalidLines, 0),
    problems: view.problems,
  };
}

/** The newest messages of the session's groups, read or not. Changes nothing. */
export async function readHistory(root: string, input: ReadInput): Promise<ReadResult> {
  checkIds([input.sessionId]);
  const view = await sessionView(root, input);
  const newest = view.mine
    .flatMap((g) => g.messages.slice((g.members.get(input.sessionId) as Member).from))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    .reverse();
  const shown = newest.slice(0, fitting(newest, input.limit ?? CHAT_READ_LIMIT)).reverse();
  return result(
    view,
    shown.map((m) => toItem(m, input.sessionId, "member")),
    view.unread.length + view.once.length,
  );
}

/**
 * The oldest unread messages, marked as read before they are returned: a one-time delivery is
 * never shown twice. With nothing unread there is no lock and no write.
 */
export async function readUnread(root: string, input: ReadInput): Promise<ReadResult> {
  const { sessionId } = input;
  checkIds([sessionId]);
  const before = await sessionView(root, input);
  if (before.unread.length + before.once.length === 0) return result(before, [], 0);
  return withStoreLock(root, async () => {
    const view = await sessionView(root, input);
    const all = [...view.once, ...view.unread];
    const count = fitting(all, input.limit ?? CHAT_READ_LIMIT);
    const items = all.slice(0, count).map((m, i) => {
      const once = i < view.once.length;
      if (once) view.cursor.delivered.add(m.id);
      else view.cursor.lastRead.set(m.group, m.id);
      return toItem(m, sessionId, once ? "once" : "member");
    });
    if (count > 0) await saveCursor(root, sessionId, view.cursor);
    return result(view, items, all.length - count);
  });
}

/**
 * Unread messages of a session that is in a group; 0 for every other session. Without the
 * session's cursor file no group is opened.
 */
export async function countUnread(root: string, sessionId: string): Promise<number> {
  if (!isSessionId(sessionId)) return 0;
  if ((await readStoreFile(cursorFile(root, sessionId))) === null) return 0;
  const view = await sessionView(root, { sessionId });
  return view.mine.length === 0 ? 0 : view.unread.length + view.once.length;
}
