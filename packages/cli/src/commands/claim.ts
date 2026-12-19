import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { defineCommand } from "citty";
import { defaultExec } from "../plan-loop/gate-exit.js";
import {
  CLAIM_PID_ENV,
  CLAIMS_RELDIR,
  type ClaimConflict,
  type ClaimEntry,
  type ClaimOwner,
  type ClaimRecord,
  type ClaimTakeover,
  claimPaths,
  claimsDir,
  normalizeClaimPath,
  readClaims,
  readTakeovers,
  releaseClaims,
} from "../plan-loop/path-claims.js";
import { processAlive, procStart, QUEUE_LEASE_SESSION_ENV } from "../plan-loop/queue-lease.js";
import { ensurePathIgnored, gitAt } from "../utils/git-local-exclude.js";

/** Env keys tried for the owner pid when `--pid` is absent, in order. */
const OWNER_PID_ENVS = [CLAIM_PID_ENV, "CLAUDE_PID"] as const;
/** Env keys tried for the session id when `--session` is absent, in order. */
const OWNER_SESSION_ENVS = ["CLAUDE_CODE_SESSION_ID", QUEUE_LEASE_SESSION_ENV] as const;

export interface ClaimOwnerInput {
  pid?: string;
  session?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * The owning agent session: `--pid`, else `AGENT_KIT_CLAIM_PID`, else
 * `CLAUDE_PID`. Never this CLI's own pid or its parent shell (both exit as
 * soon as the command returns). Throws a one-line operator message.
 */
export function resolveClaimOwner(input: ClaimOwnerInput): ClaimOwner {
  const env = input.env ?? process.env;
  let raw = input.pid?.trim() || undefined;
  let source = "--pid";
  if (!raw) {
    for (const key of OWNER_PID_ENVS) {
      if (env[key]?.trim()) {
        raw = env[key]?.trim();
        source = key;
        break;
      }
    }
  }
  if (!raw) {
    throw new Error(
      `No owner pid: pass --pid <agent session pid> or set ${CLAIM_PID_ENV}. The claim command exits right away, so its own pid cannot own a claim (from a terminal: --pid $$).`,
    );
  }
  const pid = Number(raw);
  if (!Number.isInteger(pid) || pid <= 1) {
    throw new Error(`Owner pid from ${source} is not a valid pid: ${raw}.`);
  }
  let sessionId = input.session?.trim() || null;
  if (!sessionId) {
    for (const key of OWNER_SESSION_ENVS) {
      if (env[key]?.trim()) {
        sessionId = env[key]?.trim() ?? null;
        break;
      }
    }
  }
  return { pid, start: procStart(pid), sessionId };
}

function age(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m}m` : `${Math.round(m / 60)}h`;
}

function holderLabel(holder: ClaimRecord, now: number): string {
  const session = holder.sessionId ? `, session ${holder.sessionId}` : "";
  return `pid ${holder.pid}${session}, updated ${age(now - holder.updatedAt)} ago`;
}

export function formatClaimConflict(c: ClaimConflict, now = Date.now()): string {
  const on = c.holder.path === c.path ? c.path : `${c.path} (overlaps ${c.holder.path})`;
  return `Claim held: ${on} by ${holderLabel(c.holder, now)}.`;
}

export interface ClaimListRow {
  path: string | null;
  pid: number | null;
  sessionId: string | null;
  claimedAt: string | null;
  updatedAt: string | null;
  state: "live" | "stale";
  reason: string | null;
}

export function claimListRows(entries: ClaimEntry[]): ClaimListRow[] {
  return entries.map((e) => ({
    path: e.record?.path ?? null,
    pid: e.record?.pid ?? null,
    sessionId: e.record?.sessionId ?? null,
    claimedAt: e.record ? new Date(e.record.claimedAt).toISOString() : null,
    updatedAt: e.record ? new Date(e.record.updatedAt).toISOString() : null,
    state: e.state.kind,
    reason: e.state.kind === "stale" ? e.state.reason : null,
  }));
}

export function formatTakeover(t: ClaimTakeover): string {
  const from = `pid ${t.from.pid}${t.from.sessionId ? `, session ${t.from.sessionId}` : ""}`;
  const to = `pid ${t.to.pid}${t.to.sessionId ? `, session ${t.to.sessionId}` : ""}`;
  return `  ${t.at}  ${t.path}  from ${from} (${t.reason}) to ${to}`;
}

export function renderClaimList(
  entries: ClaimEntry[],
  now = Date.now(),
  takeovers: ClaimTakeover[] = [],
): string {
  const lines: string[] = [];
  if (entries.length === 0) lines.push(`No path claims (${CLAIMS_RELDIR}).`);
  else lines.push(`Path claims (${entries.length}):`);
  for (const e of entries) {
    const what = e.record?.path ?? "(unreadable owner file)";
    const who = e.record ? holderLabel(e.record, now) : path.basename(e.lockDir);
    const state = e.state.kind === "stale" ? `  [stale: ${e.state.reason}]` : "";
    lines.push(`  ${what}  ${who}${state}`);
  }
  if (takeovers.length > 0) {
    lines.push(`Recent takeovers (${takeovers.length}):`);
    for (const t of takeovers) lines.push(formatTakeover(t));
  }
  return `${lines.join("\n")}\n`;
}

async function workspaceRoot(cwd: string): Promise<string> {
  const r = await defaultExec("git", ["rev-parse", "--show-toplevel"], { cwd });
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : cwd;
}

function positionalPaths(args: { _?: unknown }): string[] {
  return Array.isArray(args._) ? args._.map(String).filter((a) => a.trim() !== "") : [];
}

export const claimCommand = defineCommand({
  meta: {
    name: "claim",
    description:
      "Claim workspace paths for this agent session before editing them (exit 1 naming the holder when a live session holds an overlapping path); --release frees them, --list shows every claim",
  },
  args: {
    paths: {
      type: "positional",
      description: "Paths (files or directories) to claim or release",
      required: false,
    },
    release: {
      type: "boolean",
      description: "Release the named paths (all of this session's claims when none is named)",
      default: false,
    },
    list: { type: "boolean", description: "List every claim with its state", default: false },
    wait: {
      type: "string",
      description:
        "Seconds to keep retrying while a live session holds an overlapping claim (default 0); then exit 1 naming the holder",
    },
    json: { type: "boolean", description: "Print the result as JSON", default: false },
    pid: {
      type: "string",
      description: `Owning agent session pid (default: ${CLAIM_PID_ENV}, then CLAUDE_PID)`,
    },
    session: {
      type: "string",
      description:
        "Owning session id (default: CLAUDE_CODE_SESSION_ID, then the queue lease session)",
    },
    cwd: {
      type: "string",
      description:
        "Folder inside the workspace (default: current directory; claims live at the git root)",
    },
  },
  async run({ args }) {
    const json = Boolean(args.json);
    const out = (value: unknown, text: string) =>
      process.stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : text);
    const fail = (message: string) => {
      if (json) process.stdout.write(`${JSON.stringify({ error: message }, null, 2)}\n`);
      else process.stderr.write(`${message}\n`);
      process.exitCode = 1;
    };
    if (args.list && args.release) return fail("Use either --list or --release, not both.");

    const given = path.resolve(typeof args.cwd === "string" && args.cwd ? args.cwd : ".");
    // git prints the real path; resolve symlinks on the base too so relative
    // claim paths never come out as ../.. through a symlinked home.
    const cwd = await realpath(given).catch(() => given);
    const root = await workspaceRoot(cwd);

    if (args.list) {
      const entries = await readClaims(root);
      const takeovers = await readTakeovers(root);
      out(
        { root, claims: claimListRows(entries), takeovers },
        renderClaimList(entries, Date.now(), takeovers),
      );
      return;
    }

    let owner: ClaimOwner;
    let paths: string[];
    try {
      owner = resolveClaimOwner({
        pid: typeof args.pid === "string" ? args.pid : undefined,
        session: typeof args.session === "string" ? args.session : undefined,
      });
      paths = positionalPaths(args).map((p) => normalizeClaimPath(root, p, cwd));
    } catch (err) {
      return fail((err as Error).message);
    }

    if (args.release) {
      const result = await releaseClaims(root, paths.length > 0 ? paths : null, owner);
      const lines = [
        result.released.length > 0 ? `Released: ${result.released.join(", ")}` : "Released: none",
        ...result.missing.map((p) => `Not claimed: ${p}`),
        ...result.notOwned.map((c) => `Not yours: ${formatClaimConflict(c)}`),
      ];
      out(result, `${lines.join("\n")}\n`);
      if (result.notOwned.length > 0) process.exitCode = 1;
      return;
    }

    if (paths.length === 0) return fail("Name at least one path to claim (or use --list).");
    if (!processAlive({ pid: owner.pid, start: owner.start })) {
      return fail(`Owner pid ${owner.pid} is not running; a claim needs a live agent session.`);
    }
    // An install that predates the .gitignore pattern must not see claims as
    // untracked files: fall back to the clone-local .git/info/exclude.
    await mkdir(claimsDir(root), { recursive: true });
    await ensurePathIgnored(gitAt(root), root, `${CLAIMS_RELDIR}/`);
    const waitSec = typeof args.wait === "string" && args.wait ? Number(args.wait) : 0;
    if (!Number.isFinite(waitSec) || waitSec < 0) {
      return fail(`--wait takes a number of seconds: ${String(args.wait)}.`);
    }
    const result = await claimPaths(root, paths, owner, { waitMs: waitSec * 1000 });
    if (!result.ok) {
      const now = Date.now();
      out(result, `${result.conflicts.map((c) => formatClaimConflict(c, now)).join("\n")}\n`);
      if (!json) {
        process.stdout.write(
          "Nothing was claimed. Wait for that session to finish, or pick paths outside its claim.\n",
        );
      }
      process.exitCode = 1;
      return;
    }
    const lines = [
      ...(result.claimed.length > 0 ? [`Claimed: ${result.claimed.join(", ")}`] : []),
      ...(result.refreshed.length > 0 ? [`Refreshed: ${result.refreshed.join(", ")}`] : []),
      ...result.reclaimed.map(
        (r) =>
          `Reclaimed stale claim: ${r.path} (was pid ${r.pid}${r.sessionId ? `, session ${r.sessionId}` : ""})`,
      ),
      `Owner: pid ${owner.pid}${owner.sessionId ? `, session ${owner.sessionId}` : ""}`,
    ];
    out(result, `${lines.join("\n")}\n`);
  },
});
