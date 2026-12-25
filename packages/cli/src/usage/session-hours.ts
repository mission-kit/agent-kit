/**
 * One hint for a session that has been in use for many hours
 * (ADR 2026-12-20_usage-efficiency-hints-surfaces, points 2, 6 and 7).
 *
 * The session-start hook and the Claude Code PreToolUse(Bash) hook record the UTC hour in which
 * a session ran something. The ledger holds session ids and hours of the last 48 hours: no
 * prompt, path or command text. It is local and gitignored, and nothing is sent anywhere.
 */
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensurePathIgnored, gitAt } from "../utils/git-local-exclude.js";
import { KIT_PATHS } from "../utils/kit-paths.js";

export const SESSION_HOURS_RELPATH = KIT_PATHS.local.sessionHours;
/** Separate hours of activity from which the hint is given. */
export const LONG_SESSION_HOURS = 8;
const KEEP_MS = 48 * 3_600_000;

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const HOUR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}$/;

interface SessionHours {
  hours: string[];
  /** Hour of the last hint. */
  hinted?: string;
}

export function longSessionHint(hours: number): string {
  return `This session has activity in ${hours} separate hours: run \`/handoff\` and continue in a fresh session.`;
}

/** `usageHints: false` in the workspace config turns the usage hints off. */
export function usageHintsEnabled(root: string): boolean {
  try {
    const config = JSON.parse(readFileSync(path.join(root, KIT_PATHS.contract.config), "utf8"));
    return config?.usageHints !== false;
  } catch {
    return true;
  }
}

/** Sessions with their hours after `oldest`; a damaged file or entry is dropped. */
function readLedger(file: string, oldest: string): Map<string, SessionHours> {
  const sessions = new Map<string, SessionHours>();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return sessions;
  }
  for (const [id, value] of Object.entries(raw ?? {})) {
    const entry = value as Partial<SessionHours> | null;
    if (!Array.isArray(entry?.hours)) continue;
    const hours = entry.hours.filter((h) => HOUR_RE.test(String(h)) && h >= oldest);
    if (hours.length > 0) sessions.set(id, { hours, hinted: entry.hinted });
  }
  return sessions;
}

/**
 * Record this hour for the session of a hook payload. Answers the hint once per hour from
 * {@link LONG_SESSION_HOURS} on, else null. A subagent's command counts, but the hint waits for
 * the main session. Writes only when the hour or the hint is new. Never throws.
 */
export async function recordSessionHour(
  root: string,
  payload: unknown,
  now: Date = new Date(),
): Promise<string | null> {
  try {
    const { session_id: id, agent_id: agent } = (payload ?? {}) as Record<string, unknown>;
    const file = path.join(root, SESSION_HOURS_RELPATH);
    if (typeof id !== "string" || !SESSION_ID_RE.test(id) || !existsSync(path.dirname(file))) {
      return null;
    }
    const hour = now.toISOString().slice(0, 13);
    const oldest = new Date(now.getTime() - KEEP_MS).toISOString().slice(0, 13);
    const sessions = readLedger(file, oldest);
    const entry = sessions.get(id) ?? { hours: [] };
    const isNew = !entry.hours.includes(hour);
    if (isNew) entry.hours.push(hour);
    const isDue =
      entry.hours.length >= LONG_SESSION_HOURS &&
      entry.hinted !== hour &&
      !agent &&
      usageHintsEnabled(root);
    if (!isNew && !isDue) return null;
    if (isDue) entry.hinted = hour;
    sessions.set(id, entry);
    if (!existsSync(file) && !(await ensurePathIgnored(gitAt(root), root, SESSION_HOURS_RELPATH))) {
      return null;
    }
    const temp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(temp, `${JSON.stringify(Object.fromEntries(sessions))}\n`);
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
    return isDue ? longSessionHint(entry.hours.length) : null;
  } catch {
    return null;
  }
}
