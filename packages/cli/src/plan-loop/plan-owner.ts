/**
 * Cross-machine plan owner record (ADR 2026-12-19_cross-machine-plan-owner-record).
 *
 * One ref per plan on the configured remote, `refs/agent-kit/owners/<plan>`,
 * pointing at a commit whose tree holds one `owner.json`. Every event is a
 * child commit of the tip the writer read, pushed without force: the remote
 * takes only a fast-forward, so the push is the compare-and-swap.
 *
 * A record, not a lock: a session that never runs the command is not stopped.
 * Everything read from the remote is untrusted: size-capped, validated field
 * by field, and cleaned of control characters before it is returned.
 *
 * Reads fetch the ref without `--depth`: a depth fetch marks a full clone as
 * shallow, and the last takeover is in the history behind the tip.
 */

import { MACHINE_ID_RE } from "../installs/machine-id.js";
import { formatRosterAge, LIVE_ROSTER_PARTIAL_NOTES, type LiveRoster } from "./live-roster.js";
import { type OwnerGitResult, runOwnerGit } from "./owner-git.js";

export const OWNER_REF_PREFIX = "refs/agent-kit/owners/";
export const OWNER_FILE = "owner.json";
export const DEFAULT_OWNER_REMOTE = "origin";
export const DEFAULT_STALE_AFTER_HOURS = 72;
/** A refresh younger than this writes nothing. */
export const OWNER_REFRESH_MIN_MS = 60 * 60_000;
/** Budget of the `sessions --live` owners block. */
export const OWNERS_BLOCK_TIMEOUT_MS = 5_000;

const LOCAL_TIMEOUT_MS = 10_000;
const READ_TIMEOUT_MS = 20_000;
/** Longer than a read: the repository's own pre-push hook runs inside it. */
const PUSH_TIMEOUT_MS = 60_000;
const MAX_RECORD_BYTES = 16 * 1024;
const MAX_PLAN_LENGTH = 200;
const MAX_REASON_LENGTH = 500;
/** Fixed, non-personal commit identity; never the operator's. */
const COMMIT_NAME = "agent-kit owner";
const COMMIT_EMAIL = "owner@agent-kit.invalid";

const OID_RE = /^[0-9a-f]{40,64}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const LABEL_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u;
const EVENTS = ["set", "heartbeat", "release", "takeover", "conflict"] as const;

export type OwnerEvent = (typeof EVENTS)[number];

export interface OwnerParty {
  sessionId: string;
  machineId: string;
  machineLabel?: string;
}

export interface OwnerTakeoverFrom extends OwnerParty {
  todo?: string;
  heartbeatAt: string;
  ageSeconds: number;
}

export interface OwnerRecord extends OwnerParty {
  plan: string;
  todo?: string;
  event: OwnerEvent;
  /** Start of this ownership; a heartbeat or a repeated `set` keeps it. */
  setAt: string;
  heartbeatAt: string;
  /** `takeover` only. */
  from?: OwnerTakeoverFrom;
  reason?: string;
  signals?: string[];
  /** `conflict` only: the caller that lost. The owner fields stay the winner's. */
  conflict?: OwnerParty & { at: string };
}

/** Bad input or configuration (exit 2). */
export class OwnerUsageError extends Error {}
/** No owner decision is possible (exit 3); never read it as "free". */
export class OwnerUndecidedError extends Error {}

export interface OwnerConfig {
  /** The config holds a `planOwner` block: only then do the kit's routines use the record. */
  enabled: boolean;
  remote: string;
  /** False when `planOwner.remote` is unset and the default applies. */
  remoteConfigured: boolean;
  staleAfterHours: number;
  machineLabel: string | null;
}

export interface OwnerContext {
  root: string;
  config: OwnerConfig;
  /** Null when this machine has no id yet (nothing was ever recorded from it). */
  machineId: string | null;
  sessionId: string | null;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  /** Epoch ms after which no git call may run (roster block). */
  deadline?: number;
}

export interface OwnerView {
  plan: string;
  state: "free" | "live" | "stale" | "undecided";
  /** Why the record is stale or undecided. */
  reason: string | null;
  /** The record names this session on this machine. */
  self: boolean;
  heartbeatAgeSeconds: number | null;
  /** When a held record turns stale without a new heartbeat; null when free or undecided. */
  staleAt: string | null;
  record: OwnerRecord | null;
}

export type OwnerWriteResult =
  | { status: "written"; view: OwnerView }
  /** Nothing to write: refresh too recent, or nothing held. */
  | { status: "unchanged"; view: OwnerView }
  | { status: "held"; view: OwnerView; conflictRecorded: boolean };

interface Tip {
  sha: string;
  /** Null when the tip is not a readable record. */
  record: OwnerRecord | null;
}

const now = (ctx: OwnerContext) => (ctx.now ?? Date.now)();
const iso = (ms: number) => new Date(ms).toISOString();

/** Remove control, zero-width and bidirectional characters; cap the length. */
function cleanText(value: string, max: number): string {
  return value
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ")
    .trim()
    .slice(0, max);
}

// --- Input ---------------------------------------------------------------

export function parseOwnerConfig(raw: Record<string, unknown> | null): OwnerConfig {
  const block = raw?.planOwner ?? null;
  if (block !== null && (typeof block !== "object" || Array.isArray(block))) {
    throw new OwnerUsageError("planOwner must be an object.");
  }
  const o = (block ?? {}) as Record<string, unknown>;
  const remote = o.remote ?? null;
  if (remote !== null && (typeof remote !== "string" || !/^[A-Za-z0-9_][\w./-]*$/.test(remote))) {
    throw new OwnerUsageError("planOwner.remote must be the name of a git remote.");
  }
  const hours = o.staleAfterHours ?? DEFAULT_STALE_AFTER_HOURS;
  if (typeof hours !== "number" || !Number.isFinite(hours) || hours <= 0) {
    throw new OwnerUsageError("planOwner.staleAfterHours must be a number above 0.");
  }
  const label = o.machineLabel ?? null;
  return {
    enabled: block !== null,
    remote: remote ?? DEFAULT_OWNER_REMOTE,
    remoteConfigured: remote !== null,
    staleAfterHours: hours,
    machineLabel: label === null ? null : parseMachineLabel(label),
  };
}

export function parseMachineLabel(value: unknown): string {
  if (typeof value === "string" && LABEL_RE.test(value.trim())) return value.trim();
  throw new OwnerUsageError(
    "The machine label takes letters, digits, spaces, `.`, `_` and `-` (64 at most).",
  );
}

/** A session or to-do id: no space, `/` or `@`, so it cannot hold a path or an e-mail. */
export function parseOwnerId(value: string, what: string): string {
  if (ID_RE.test(value)) return value;
  throw new OwnerUsageError(`The ${what} takes letters, digits, \`.\`, \`_\`, \`:\` and \`-\`.`);
}

export function parseTakeoverReason(value: string): string {
  const reason = cleanText(value, MAX_REASON_LENGTH + 1);
  if (!reason) throw new OwnerUsageError("--takeover needs --reason <text>.");
  if (reason.length > MAX_REASON_LENGTH) {
    throw new OwnerUsageError(`--reason takes ${MAX_REASON_LENGTH} characters at most.`);
  }
  if (/[^\s@]+@[^\s@]+/.test(reason) || /(^|[\s"'`(=])(~|[A-Za-z]:|\/[^\s/]+)[\\/]/.test(reason)) {
    throw new OwnerUsageError(
      "--reason must not hold an e-mail address or a file path: every reader of the remote can read it.",
    );
  }
  return reason;
}

/** `<plan>`, `<plan>.plan.md` or a path to it: all name the same record. */
export async function parsePlanName(ctx: OwnerContext, input: string): Promise<string> {
  const plan = (input.trim().split(/[\\/]/).pop() ?? "").replace(/\.plan\.md$/i, "");
  if (plan && plan.length <= MAX_PLAN_LENGTH && cleanText(plan, MAX_PLAN_LENGTH) === plan) {
    const r = await git(ctx, ["check-ref-format", `${OWNER_REF_PREFIX}${plan}`]);
    if (r.code === 0) return plan;
    if (r.failure) throw new OwnerUndecidedError(`git check-ref-format: ${r.failure}`);
  }
  throw new OwnerUsageError("Not a valid plan name: it must be usable as a git ref name.");
}

// --- Git -----------------------------------------------------------------

function git(
  ctx: OwnerContext,
  args: readonly string[],
  opts: { input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<OwnerGitResult> {
  const limit = opts.timeoutMs ?? LOCAL_TIMEOUT_MS;
  const left = ctx.deadline === undefined ? limit : ctx.deadline - Date.now();
  return runOwnerGit(args, {
    cwd: ctx.root,
    env: { ...(ctx.env ?? process.env), ...opts.env },
    input: opts.input,
    timeoutMs: Math.min(limit, left),
  });
}

/** Why a remote read failed. Never git's own text: it can hold a URL with a token. */
function failureReason(what: string, r: OwnerGitResult): string {
  if (r.failure === "timeout") return `${what} timed out`;
  if (r.failure) return `${what}: ${r.failure}`;
  if (
    /authentication failed|could not read (username|password)|permission denied|access denied|\b40[13]\b/i.test(
      r.stderr,
    )
  ) {
    return `${what}: access refused`;
  }
  return `${what} exited ${r.code}`;
}

async function gitOut(
  ctx: OwnerContext,
  args: readonly string[],
  opts: { input?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<Buffer> {
  const r = await git(ctx, args, opts);
  if (r.code !== 0) throw new OwnerUndecidedError(failureReason(`git ${args[0]}`, r));
  return r.stdout;
}

/** False when there is no shared remote to hold a record (`disabled`). */
export async function ownerRemoteAvailable(ctx: OwnerContext): Promise<boolean> {
  const names = (await gitOut(ctx, ["remote"])).toString("utf8").split("\n").filter(Boolean);
  if (names.includes(ctx.config.remote)) return true;
  if (names.length > 0 && ctx.config.remoteConfigured) {
    throw new OwnerUndecidedError("planOwner.remote names a remote this repository does not have");
  }
  return false;
}

/** Tips by plan name: one `ls-remote`, one `fetch` for the commits not here yet. */
async function readTips(ctx: OwnerContext, plan: string | null): Promise<Map<string, Tip>> {
  const { remote } = ctx.config;
  const ls = await git(ctx, ["ls-remote", "--", remote, `${OWNER_REF_PREFIX}${plan ?? "*"}`], {
    timeoutMs: READ_TIMEOUT_MS,
  });
  if (ls.code !== 0) throw new OwnerUndecidedError(failureReason("reading the remote", ls));
  const shas = new Map<string, string>();
  for (const line of ls.stdout.toString("utf8").split("\n")) {
    const [sha = "", ref = ""] = line.split("\t");
    if (!OID_RE.test(sha) || !ref.startsWith(OWNER_REF_PREFIX)) continue;
    const name = ref.slice(OWNER_REF_PREFIX.length);
    if (plan === null ? isListablePlan(name) : name === plan) shas.set(name, sha);
  }
  if (shas.size === 0) return new Map();

  const check = await gitOut(ctx, ["cat-file", "--batch-check"], {
    input: `${[...shas.values()].join("\n")}\n`,
  });
  const present = check.toString("utf8").split("\n");
  const missing = [...shas.keys()].filter((_, i) => !/^\S+ commit \d+$/.test(present[i] ?? ""));
  if (missing.length > 0) {
    const fetched = await git(
      ctx,
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-prune",
        "--no-write-fetch-head",
        "--no-auto-maintenance",
        "--no-recurse-submodules",
        "--refmap=",
        "--",
        remote,
        ...missing.map((name) => `${OWNER_REF_PREFIX}${name}`),
      ],
      { timeoutMs: READ_TIMEOUT_MS },
    );
    if (fetched.code !== 0) {
      throw new OwnerUndecidedError(failureReason("fetching the record", fetched));
    }
  }
  const names = [...shas.keys()];
  const blobs = await readOwnerFiles(ctx, [...shas.values()]);
  return new Map(
    names.map((name, i) => [
      name,
      { sha: shas.get(name) as string, record: parseOwnerRecord(blobs[i] ?? null, name) },
    ]),
  );
}

function isListablePlan(name: string): boolean {
  return (
    name !== "" &&
    !name.includes("/") &&
    name.length <= MAX_PLAN_LENGTH &&
    cleanText(name, MAX_PLAN_LENGTH) === name
  );
}

/** `owner.json` of each commit; null when absent, not a blob or over the size cap. */
async function readOwnerFiles(ctx: OwnerContext, shas: string[]): Promise<Array<string | null>> {
  const specs = shas.map((sha) => `${sha}:${OWNER_FILE}`);
  const sizes = (
    await gitOut(ctx, ["cat-file", "--batch-check"], { input: `${specs.join("\n")}\n` })
  )
    .toString("utf8")
    .split("\n");
  // Object ids only from here on: a size was read for each one that is asked for.
  const oids = specs.map((_, i) => {
    const m = /^([0-9a-f]{40,64}) blob (\d+)$/.exec(sizes[i] ?? "");
    return m && Number(m[2]) <= MAX_RECORD_BYTES ? (m[1] as string) : null;
  });
  const wanted = [...new Set(oids.filter((o): o is string => o !== null))];
  const text = new Map<string, string>();
  // In slices, so many records never meet the output cap.
  for (let i = 0; i < wanted.length; i += 200) {
    const body = await gitOut(ctx, ["cat-file", "--batch"], {
      input: `${wanted.slice(i, i + 200).join("\n")}\n`,
    });
    for (let at = 0; at < body.length; ) {
      const eol = body.indexOf(10, at);
      const m = /^([0-9a-f]{40,64}) blob (\d+)$/.exec(body.subarray(at, eol).toString("utf8"));
      if (eol < 0 || !m) break;
      const end = eol + 1 + Number(m[2]);
      text.set(m[1] as string, body.subarray(eol + 1, end).toString("utf8"));
      at = end + 1;
    }
  }
  return oids.map((oid) => (oid === null ? null : (text.get(oid) ?? null)));
}

// --- Record --------------------------------------------------------------

function parseParty(value: unknown): OwnerParty | null {
  if (!value || typeof value !== "object") return null;
  const o = value as Record<string, unknown>;
  if (typeof o.sessionId !== "string" || !ID_RE.test(o.sessionId)) return null;
  if (typeof o.machineId !== "string" || !MACHINE_ID_RE.test(o.machineId)) return null;
  if (o.machineLabel === undefined) return { sessionId: o.sessionId, machineId: o.machineId };
  if (typeof o.machineLabel !== "string" || !LABEL_RE.test(o.machineLabel)) return null;
  return { sessionId: o.sessionId, machineId: o.machineId, machineLabel: o.machineLabel };
}

const isTime = (v: unknown): v is string =>
  typeof v === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v) && Number.isFinite(Date.parse(v));
const isOptionalId = (v: unknown): v is string | undefined =>
  v === undefined || (typeof v === "string" && ID_RE.test(v));

/** Known fields only; null when any of them is not what this CLI writes. */
export function parseOwnerRecord(raw: string | null, plan: string): OwnerRecord | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const party = parseParty(value);
  if (!party) return null;
  const o = value as Record<string, unknown>;
  const event = EVENTS.find((e) => e === o.event);
  if (!event || o.plan !== plan || !isOptionalId(o.todo)) return null;
  if (!isTime(o.setAt) || !isTime(o.heartbeatAt)) return null;
  const record: OwnerRecord = {
    plan,
    ...(o.todo !== undefined ? { todo: o.todo } : {}),
    event,
    ...party,
    setAt: o.setAt,
    heartbeatAt: o.heartbeatAt,
  };
  if (event === "takeover") {
    const from = parseParty(o.from);
    const f = o.from as Record<string, unknown>;
    if (!from || !isOptionalId(f.todo) || !isTime(f.heartbeatAt)) return null;
    if (typeof f.ageSeconds !== "number" || typeof o.reason !== "string") return null;
    record.from = {
      ...from,
      ...(f.todo !== undefined ? { todo: f.todo } : {}),
      heartbeatAt: f.heartbeatAt,
      ageSeconds: f.ageSeconds,
    };
    record.reason = cleanText(o.reason, MAX_REASON_LENGTH);
    record.signals = (Array.isArray(o.signals) ? o.signals : [])
      .filter((s): s is string => typeof s === "string")
      .slice(0, 20)
      .map((s) => cleanText(s, 200));
  }
  if (event === "conflict") {
    const loser = parseParty(o.conflict);
    const at = (o.conflict as Record<string, unknown> | undefined)?.at;
    if (!loser || !isTime(at)) return null;
    record.conflict = { ...loser, at };
  }
  return record;
}

/** The owner fields of a record, without its event and event-only fields. */
function ownerFields(r: OwnerRecord): Omit<OwnerRecord, "event"> {
  const { event: _event, from: _from, reason: _reason, signals: _s, conflict: _c, ...owner } = r;
  return owner;
}

function caller(ctx: OwnerContext): OwnerParty {
  if (!ctx.sessionId) {
    throw new OwnerUsageError(
      "No session id: pass --session <id> or set CLAUDE_CODE_SESSION_ID (the owner is a session on a machine).",
    );
  }
  if (!ctx.machineId) throw new OwnerUsageError("No machine id.");
  const { machineLabel } = ctx.config;
  return {
    sessionId: ctx.sessionId,
    machineId: ctx.machineId,
    ...(machineLabel ? { machineLabel } : {}),
  };
}

// --- Liveness ------------------------------------------------------------

/**
 * What this clone's roster says about a session of this machine: information
 * for `owner status`, never a reason to call a record stale. The roster sees
 * one clone, and a lease holder's row can show the lease session in place of
 * the agent's own, so that row and a partial roster give `unknown`.
 */
export type RosterSession = "listed" | "not listed" | "unknown";

export function rosterSession(roster: LiveRoster, sessionId: string): RosterSession {
  if (roster.rows.some((r) => r.sessionId === sessionId)) return "listed";
  const partial: readonly string[] = Object.values(LIVE_ROSTER_PARTIAL_NOTES);
  if (roster.notes.some((n) => partial.includes(n))) return "unknown";
  const lease = roster.lease.kind === "free" ? null : roster.lease.lease;
  const unclear = roster.rows.some(
    (r) => r.sessionId === null || (r.leaseHolder && lease && r.sessionId === lease.session),
  );
  return unclear ? "unknown" : "not listed";
}

/** Heartbeat age alone decides between live and stale (ADR amendment 2026-12-24). */
function viewOf(ctx: OwnerContext, plan: string, tip: Tip | null): OwnerView {
  const base = {
    plan,
    reason: null,
    self: false,
    heartbeatAgeSeconds: null,
    staleAt: null,
    record: null,
  };
  if (!tip) return { ...base, state: "free" };
  const { record } = tip;
  if (!record) return { ...base, state: "undecided", reason: "the tip is not a readable record" };
  const ageMs = Math.max(0, now(ctx) - Date.parse(record.heartbeatAt));
  const view = {
    ...base,
    record,
    self: record.machineId === ctx.machineId && record.sessionId === ctx.sessionId,
    heartbeatAgeSeconds: Math.floor(ageMs / 1000),
  };
  if (record.event === "release") return { ...view, state: "free" };
  const { staleAfterHours } = ctx.config;
  const staleMs = staleAfterHours * 3_600_000;
  const staleAt = iso(Date.parse(record.heartbeatAt) + staleMs);
  if (ageMs >= staleMs) {
    return {
      ...view,
      staleAt,
      state: "stale",
      reason: `heartbeat ${formatRosterAge(view.heartbeatAgeSeconds)} old, threshold ${staleAfterHours} h`,
    };
  }
  return { ...view, staleAt, state: "live" };
}

// --- Reads ---------------------------------------------------------------

/** The named plan (free when it has no ref), or every plan with a record. */
export async function readOwners(ctx: OwnerContext, plan: string | null): Promise<OwnerView[]> {
  return viewsOf(ctx, plan, await readTips(ctx, plan));
}

function viewsOf(ctx: OwnerContext, plan: string | null, tips: Map<string, Tip>): OwnerView[] {
  const names = plan === null ? [...tips.keys()].sort() : [plan];
  const views: OwnerView[] = [];
  for (const name of names) views.push(viewOf(ctx, name, tips.get(name) ?? null));
  return views;
}

export interface OwnerStatus extends OwnerView {
  /** Newest takeover event in the plan's history. */
  lastTakeover: OwnerRecord | null;
}

/** {@link readOwners} plus each plan's last takeover (`owner status`). */
export async function readOwnerStatus(
  ctx: OwnerContext,
  plan: string | null,
): Promise<OwnerStatus[]> {
  const tips = await readTips(ctx, plan);
  const out: OwnerStatus[] = [];
  for (const view of viewsOf(ctx, plan, tips)) {
    const tip = tips.get(view.plan);
    out.push({ ...view, lastTakeover: tip ? await lastTakeover(ctx, view.plan, tip.sha) : null });
  }
  return out;
}

async function lastTakeover(
  ctx: OwnerContext,
  plan: string,
  tip: string,
): Promise<OwnerRecord | null> {
  const found = await gitOut(ctx, [
    "rev-list",
    "-1",
    `--grep=^${commitSubject("takeover")}$`,
    tip,
    "--",
  ]);
  const sha = found.toString("utf8").trim();
  if (!OID_RE.test(sha)) return null;
  const record = parseOwnerRecord((await readOwnerFiles(ctx, [sha]))[0] ?? null, plan);
  return record?.event === "takeover" ? record : null;
}

// --- Writes --------------------------------------------------------------

const commitSubject = (event: OwnerEvent) => `agent-kit owner: ${event}`;

/** One event commit, built with plumbing: no index, working tree or branch is touched. */
async function commitRecord(
  ctx: OwnerContext,
  parent: string | null,
  record: OwnerRecord,
): Promise<string> {
  const oid = async (args: string[], input: string, env?: NodeJS.ProcessEnv) => {
    const out = (await gitOut(ctx, args, { input, env })).toString("utf8").trim();
    if (!OID_RE.test(out)) throw new OwnerUndecidedError(`git ${args[0]} gave no object id`);
    return out;
  };
  const blob = await oid(["hash-object", "-w", "--stdin"], `${JSON.stringify(record, null, 2)}\n`);
  const tree = await oid(["mktree"], `100644 blob ${blob}\t${OWNER_FILE}\n`);
  // UTC, so the commit does not carry the machine's time zone.
  const date = `@${Math.floor(now(ctx) / 1000)} +0000`;
  return oid(
    ["commit-tree", tree, ...(parent ? ["-p", parent] : [])],
    commitSubject(record.event),
    {
      GIT_AUTHOR_NAME: COMMIT_NAME,
      GIT_AUTHOR_EMAIL: COMMIT_EMAIL,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: COMMIT_NAME,
      GIT_COMMITTER_EMAIL: COMMIT_EMAIL,
      GIT_COMMITTER_DATE: date,
    },
  );
}

/** Plain push, never forced: only a fast-forward from the tip that was read lands. */
async function pushCommit(ctx: OwnerContext, plan: string, sha: string): Promise<boolean> {
  const r = await git(
    ctx,
    [
      "push",
      "--quiet",
      "--no-recurse-submodules",
      "--",
      ctx.config.remote,
      `${sha}:${OWNER_REF_PREFIX}${plan}`,
    ],
    { timeoutMs: PUSH_TIMEOUT_MS },
  );
  return r.code === 0;
}

/**
 * Commit and push one event. `landed`, or the new tip when another writer came
 * first. Throws when neither can be told.
 */
async function writeEvent(
  ctx: OwnerContext,
  plan: string,
  parent: string | null,
  record: OwnerRecord,
): Promise<{ landed: true } | { landed: false; tip: Tip | null }> {
  const sha = await commitRecord(ctx, parent, record);
  if (await pushCommit(ctx, plan, sha)) return { landed: true };
  const tip = (await readTips(ctx, plan)).get(plan) ?? null;
  if (tip && (tip.sha === sha || (await isAncestor(ctx, sha, tip.sha)))) return { landed: true };
  if ((tip?.sha ?? null) === parent) {
    throw new OwnerUndecidedError("the remote did not take the push and the record did not move");
  }
  if (tip && !tip.record) {
    throw new OwnerUndecidedError("another writer moved the ref to an unreadable record");
  }
  return { landed: false, tip };
}

/** The push can land and lose its answer, with a later event already on top. */
async function isAncestor(ctx: OwnerContext, sha: string, tip: string): Promise<boolean> {
  return (await git(ctx, ["merge-base", "--is-ancestor", sha, tip])).code === 0;
}

function requireDecided(view: OwnerView): void {
  if (view.state === "undecided") throw new OwnerUndecidedError(view.reason ?? "unreadable record");
}

const written = async (ctx: OwnerContext, record: OwnerRecord): Promise<OwnerWriteResult> => ({
  status: "written",
  view: viewOf(ctx, record.plan, { sha: "", record }),
});

const MOVING = "the ref keeps moving; run the command again";

export interface SetOwnerOptions {
  todo?: string;
  /** Reason of an explicit takeover; needed only when a stale owner is replaced. */
  takeoverReason?: string;
}

export async function setOwner(
  ctx: OwnerContext,
  plan: string,
  opts: SetOwnerOptions = {},
): Promise<OwnerWriteResult> {
  const me = caller(ctx);
  let tip = (await readTips(ctx, plan)).get(plan) ?? null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const view = viewOf(ctx, plan, tip);
    requireDecided(view);
    const holder = view.state === "free" || view.self ? null : (view.record as OwnerRecord);
    if (holder && attempt > 0) {
      return { status: "held", view, conflictRecorded: await recordConflict(ctx, me, tip as Tip) };
    }
    if (holder && (view.state === "live" || opts.takeoverReason === undefined)) {
      return { status: "held", view, conflictRecorded: false };
    }
    const at = iso(now(ctx));
    const renewed = view.self && view.state !== "free" ? view.record : null;
    const record: OwnerRecord = {
      plan,
      ...(opts.todo ? { todo: opts.todo } : {}),
      event: holder ? "takeover" : "set",
      ...me,
      setAt: renewed?.setAt ?? at,
      heartbeatAt: at,
    };
    if (holder) {
      const { sessionId, machineId, machineLabel, todo, heartbeatAt } = holder;
      const ageSeconds = view.heartbeatAgeSeconds ?? 0;
      record.from = {
        sessionId,
        machineId,
        ...(machineLabel ? { machineLabel } : {}),
        ...(todo ? { todo } : {}),
        heartbeatAt,
        ageSeconds,
      };
      record.reason = opts.takeoverReason;
      record.signals = [view.reason ?? "stale"];
    }
    const result = await writeEvent(ctx, plan, tip?.sha ?? null, record);
    if (result.landed) return written(ctx, record);
    tip = result.tip;
  }
  const view = viewOf(ctx, plan, tip);
  requireDecided(view);
  if (view.state !== "free" && !view.self) {
    return { status: "held", view, conflictRecorded: await recordConflict(ctx, me, tip as Tip) };
  }
  throw new OwnerUndecidedError(MOVING);
}

/** One attempt, best effort: the caller lost and exits 1 either way. */
async function recordConflict(ctx: OwnerContext, me: OwnerParty, tip: Tip): Promise<boolean> {
  const record: OwnerRecord = {
    ...ownerFields(tip.record as OwnerRecord),
    event: "conflict",
    conflict: { ...me, at: iso(now(ctx)) },
  };
  try {
    return await pushCommit(ctx, record.plan, await commitRecord(ctx, tip.sha, record));
  } catch {
    return false;
  }
}

/**
 * The owner's own `heartbeat` or `release`. A rejected push is re-parented once
 * while the new tip still names this session (a loser's `conflict` came first).
 */
export async function appendOwnEvent(
  ctx: OwnerContext,
  plan: string,
  event: "heartbeat" | "release",
): Promise<OwnerWriteResult> {
  if (!ctx.sessionId) caller(ctx);
  let tip = (await readTips(ctx, plan)).get(plan) ?? null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const view = viewOf(ctx, plan, tip);
    requireDecided(view);
    if (view.state === "free") return { status: "unchanged", view };
    if (!view.self) return { status: "held", view, conflictRecorded: false };
    const owned = view.record as OwnerRecord;
    if (event === "heartbeat" && now(ctx) - Date.parse(owned.heartbeatAt) < OWNER_REFRESH_MIN_MS) {
      return { status: "unchanged", view };
    }
    const record: OwnerRecord = { ...ownerFields(owned), event, heartbeatAt: iso(now(ctx)) };
    const result = await writeEvent(ctx, plan, tip?.sha ?? null, record);
    if (result.landed) return written(ctx, record);
    tip = result.tip;
  }
  const view = viewOf(ctx, plan, tip);
  if (view.state === "free") return { status: "unchanged", view };
  if (!view.self) return { status: "held", view, conflictRecorded: false };
  throw new OwnerUndecidedError(MOVING);
}

// --- Text ----------------------------------------------------------------

/** `session X on <label or machine id>, to-do p1, heartbeat 3h ago`. */
export function formatOwner(record: OwnerRecord, ageSeconds: number | null): string {
  const todo = record.todo ? `, to-do ${record.todo}` : "";
  return `session ${record.sessionId} on ${record.machineLabel ?? record.machineId}${todo}, heartbeat ${formatRosterAge(ageSeconds)} ago`;
}

// --- Roster block --------------------------------------------------------

/** `sessions --live`: plans held live by another machine. */
export interface OwnersBlock {
  status: "ok" | "disabled" | "unreadable";
  reason: string | null;
  owners: Array<{
    plan: string;
    todo: string | null;
    sessionId: string;
    machineId: string;
    machineLabel: string | null;
    heartbeatAt: string;
    heartbeatAgeSeconds: number;
  }>;
  /** Plans whose record could not be read: not free. */
  undecided: string[];
}

export const unreadableOwners = (reason: string): OwnersBlock => ({
  status: "unreadable",
  reason,
  owners: [],
  undecided: [],
});

/** Never throws: a failed or slow read is one `unreadable` block. */
export async function collectOwnersBlock(ctx: OwnerContext): Promise<OwnersBlock> {
  try {
    if (!(await ownerRemoteAvailable(ctx))) {
      return { status: "disabled", reason: "no remote", owners: [], undecided: [] };
    }
    const views = await readOwners(ctx, null);
    return {
      status: "ok",
      reason: null,
      owners: views
        .filter((v) => v.state === "live" && v.record?.machineId !== ctx.machineId)
        .map((v) => {
          const r = v.record as OwnerRecord;
          return {
            plan: v.plan,
            todo: r.todo ?? null,
            sessionId: r.sessionId,
            machineId: r.machineId,
            machineLabel: r.machineLabel ?? null,
            heartbeatAt: r.heartbeatAt,
            heartbeatAgeSeconds: v.heartbeatAgeSeconds ?? 0,
          };
        }),
      undecided: views.filter((v) => v.state === "undecided").map((v) => v.plan),
    };
  } catch (err) {
    return unreadableOwners(err instanceof Error ? err.message : "unknown error");
  }
}

export function renderOwnersBlock(block: OwnersBlock): string {
  if (block.status !== "ok") return `owners: ${block.status} (${block.reason})`;
  if (block.owners.length === 0 && block.undecided.length === 0) {
    return "owners: no plan held by another machine";
  }
  return [
    "owners (plans held by another machine):",
    ...block.owners.map(
      (o) =>
        `  ${o.plan}  ${o.todo ? `to-do ${o.todo}` : "no to-do"}  ${o.machineLabel ?? o.machineId}  heartbeat ${formatRosterAge(o.heartbeatAgeSeconds)} ago`,
    ),
    ...block.undecided.map((plan) => `  ${plan}  unreadable record`),
  ].join("\n");
}
