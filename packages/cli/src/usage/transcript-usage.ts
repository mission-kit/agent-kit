/**
 * Token counts of the Claude Code transcripts saved on this machine, for
 * `agent-kit usage` (ADR 2026-08-14_mc-idle-session-token-cost-no-go, amend
 * 2026-12-24 and 2026-12-24b). Read-only and local: no network, nothing written.
 *
 * The transcript format is internal to Claude Code and changes between
 * versions, so this reader keeps an allowlist ({@link pickRecord}) and answers
 * `unknown` (null here) for whatever it does not recognise. It never estimates.
 * No prompt, reply, tool input or result, title or description leaves
 * `pickRecord`.
 *
 * One API call is written as several records that repeat the same usage, so
 * calls are deduplicated by `message.id` + `requestId`, across files.
 *
 * One call can cover several model requests, listed in `usage.iterations`
 * (https://platform.claude.com/docs/en/agents-and-tools/tool-use/advisor-tool,
 * read 2026-12-24): `message` requests run on the call's own model and add up
 * to the top-level counts; `advisor_message` requests run on the model they
 * name and are not in those counts.
 *
 * Node built-ins only (thin-deps ADRs 2026-08-27, 2026-09-05).
 */
import { createReadStream, existsSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { claudeProjectDir } from "../../../../dashboard/lib/chat-sessions.mjs";
import { LineSplitter } from "../plan-loop/line-splitter.js";
import {
  hasListPrice,
  LIST_PRICE_DATE,
  LIST_PRICE_MODEL_IDS_SOURCE,
  LIST_PRICE_SOURCE,
  listPrices,
} from "./list-prices.js";
import { readWorkerTodos } from "./worker-todos.js";

const SESSION_FILE_RE = /^[0-9a-f]{8}-[0-9a-f-]{27}\.jsonl$/i;
const WORKER_FILE_RE = /^agent-.+\.jsonl$/;
/** Model id Claude Code writes on records it made itself; no API call is behind them. */
const SYNTHETIC_MODEL = "<synthetic>";
const UNKNOWN_ID = "unknown";

type Rec = Record<string, unknown>;
const isRecord = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const count = (v: unknown): number | null =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** One model request of a call. `null` is "the record does not say". */
interface ModelRequest {
  /** False for an advisor: another model, with a context of its own. */
  executor: boolean;
  model: string | null;
  input: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  cacheWrite5m: number | null;
  cacheWrite1h: number | null;
  output: number | null;
}

/** One API call. */
interface Call {
  sessionId: string;
  /** null for the main thread of the session. */
  agentId: string | null;
  at: number | null;
  serviceTier: string | null;
  speed: string | null;
  /** null when the breakdown is in an unknown shape or contradicts the call's own counts. */
  requests: ModelRequest[] | null;
}

type Picked =
  | { kind: "call"; key: string; version: string | null; call: Call }
  | {
      kind: "unreadable";
      sessionId: string;
      agentId: string | null;
      at: number | null;
      version: string | null;
    }
  | { kind: "synthetic" }
  | { kind: "other" };

/** Token counts of one usage object: the call's own or one of its iterations. */
function pickCounts(usage: Rec): Omit<ModelRequest, "executor" | "model"> {
  const cacheWrite = count(usage.cache_creation_input_tokens);
  const split = isRecord(usage.cache_creation) ? usage.cache_creation : {};
  let cacheWrite5m = count(split.ephemeral_5m_input_tokens);
  let cacheWrite1h = count(split.ephemeral_1h_input_tokens);
  if (cacheWrite === 0) {
    cacheWrite5m = 0;
    cacheWrite1h = 0;
  } else if (
    cacheWrite5m === null ||
    cacheWrite1h === null ||
    cacheWrite5m + cacheWrite1h !== cacheWrite
  ) {
    cacheWrite5m = null;
    cacheWrite1h = null;
  }
  return {
    input: count(usage.input_tokens),
    cacheRead: count(usage.cache_read_input_tokens),
    cacheWrite,
    cacheWrite5m,
    cacheWrite1h,
    output: count(usage.output_tokens),
  };
}

/** Sum of a field over requests; unknown as soon as one of them does not say. */
function sumOf(requests: ModelRequest[], field: (r: ModelRequest) => number | null): number | null {
  let total = 0;
  for (const r of requests) {
    const v = field(r);
    if (v === null) return null;
    total += v;
  }
  return total;
}

/**
 * The model requests behind one call. Without `iterations` (absent or empty)
 * the call is one request. A breakdown is used only when every type is known
 * and its executor requests add up to the call's own counts.
 */
function pickRequests(usage: Rec, model: string | null): ModelRequest[] | null {
  const own = pickCounts(usage);
  const iterations = usage.iterations ?? [];
  if (!Array.isArray(iterations)) return null;
  if (iterations.length === 0) return [{ executor: true, model, ...own }];
  const requests: ModelRequest[] = [];
  for (const it of iterations) {
    if (!isRecord(it)) return null;
    const named = text(it.model);
    if (it.type === "message") {
      requests.push({ executor: true, model: named ?? model, ...pickCounts(it) });
    } else if (it.type === "advisor_message") {
      requests.push({ executor: false, model: named, ...pickCounts(it) });
    } else {
      return null;
    }
  }
  const executor = requests.filter((r) => r.executor);
  for (const field of ["input", "cacheRead", "cacheWrite", "output"] as const) {
    if (sumOf(executor, (r) => r[field]) !== own[field]) return null;
  }
  return requests;
}

/**
 * The allowlist: every field this module may take from a transcript line is
 * read here, in {@link pickCounts} or in {@link pickRequests}. Of an iteration
 * those are its `type`, its `model` and its token counts.
 */
function pickRecord(line: string, worker: boolean): Picked {
  let rec: unknown;
  try {
    rec = JSON.parse(line);
  } catch {
    rec = undefined;
  }
  if (isRecord(rec) && rec.type !== "assistant") return { kind: "other" };
  const r = isRecord(rec) ? rec : {};
  const message = isRecord(r.message) ? r.message : {};
  const model = text(message.model);
  if (model === SYNTHETIC_MODEL) return { kind: "synthetic" };

  const parsed = Date.parse(text(r.timestamp) ?? "");
  const at = Number.isNaN(parsed) ? null : parsed;
  const sessionId = text(r.sessionId) ?? UNKNOWN_ID;
  const agentId = text(r.agentId) ?? (worker ? UNKNOWN_ID : null);
  const version = text(r.version);
  const id = text(message.id);
  const requestId = text(r.requestId);
  const usage = message.usage;
  if (!id || !requestId || !isRecord(usage)) {
    return { kind: "unreadable", sessionId, agentId, at, version };
  }

  return {
    kind: "call",
    key: `${id}\u0000${requestId}`,
    version,
    call: {
      sessionId,
      agentId,
      at,
      serviceTier: text(usage.service_tier),
      speed: text(usage.speed),
      requests: pickRequests(usage, model),
    },
  };
}

const TOKEN_FIELDS = [
  "input",
  "cacheRead",
  "cacheWrite",
  "cacheWrite5m",
  "cacheWrite1h",
  "output",
] as const;

/** Records of one call should agree; a field on which they differ is not known. */
function mergeRepeat(first: Call, repeat: Call): void {
  if (first.serviceTier !== repeat.serviceTier) first.serviceTier = null;
  if (first.speed !== repeat.speed) first.speed = null;
  const a = first.requests;
  const b = repeat.requests;
  if (!a || !b || a.length !== b.length || a.some((r, i) => r.executor !== b[i]?.executor)) {
    first.requests = null;
    return;
  }
  a.forEach((r, i) => {
    const other = b[i] as ModelRequest;
    if (r.model !== other.model) r.model = null;
    for (const field of TOKEN_FIELDS) if (r[field] !== other[field]) r[field] = null;
  });
}

/** Tokens in the model's context for one request: the whole prompt, cached or not. */
function promptTokens(r: ModelRequest): number | null {
  if (r.input === null || r.cacheRead === null || r.cacheWrite === null) return null;
  return r.input + r.cacheRead + r.cacheWrite;
}

/** Largest prompt of the call's own model; an advisor has a context of its own. */
function peakPrompt(requests: ModelRequest[]): number | null {
  let peak: number | null = null;
  for (const r of requests) {
    if (!r.executor) continue;
    const prompt = promptTokens(r);
    if (prompt === null) return null;
    peak = Math.max(peak ?? 0, prompt);
  }
  return peak;
}

function requestPriceUsd(r: ModelRequest, call: Call): number | null {
  const prompt = promptTokens(r);
  if (
    prompt === null ||
    r.input === null ||
    r.cacheRead === null ||
    r.cacheWrite5m === null ||
    r.cacheWrite1h === null ||
    r.output === null
  ) {
    return null;
  }
  // `speed` describes the call's own model; an advisor's is not stated.
  if (!r.executor && call.speed !== "standard") return null;
  const p = listPrices({
    model: r.model,
    serviceTier: call.serviceTier,
    speed: call.speed,
    promptTokens: prompt,
  });
  if (!p) return null;
  const perMillion =
    r.input * p.input +
    r.cacheRead * p.read +
    r.cacheWrite5m * p.write5m +
    r.cacheWrite1h * p.write1h +
    r.output * p.output;
  return perMillion / 1_000_000;
}

/** A figure over many calls. `value` is null when no call reported it. */
export interface Measure {
  value: number | null;
  /** Calls whose value is unknown and is therefore not in `value`. */
  unknownCalls: number;
}

export interface UsageFigures {
  calls: number;
  /** Assistant records in an unknown shape; they are in no figure. */
  unreadableRecords: number;
  input: Measure;
  cacheRead: Measure;
  cacheWrite: Measure;
  cacheWrite5m: Measure;
  cacheWrite1h: Measure;
  output: Measure;
  /** Largest prompt (input + cache read + cache write) of one request, advisors left out. */
  peakContext: Measure;
  listPriceUsd: Measure;
}

export interface UsageRow extends UsageFigures {
  sessionId: string;
  /** null for a session row. */
  agentId: string | null;
  from: string | null;
  to: string | null;
}

export interface SessionUsageRow extends UsageRow {
  /** Workers (subagents) of the session; their calls are included in the row. */
  workers: number;
}

export interface UsageReport {
  version: 1;
  harness: "claude-code";
  workspace: string;
  projectDir: string | null;
  /** `unrecognised`: transcripts exist, but none has a record this reader knows. */
  status: "ok" | "none" | "unrecognised";
  filter: { since: string | null; until: string | null };
  from: string | null;
  to: string | null;
  clientVersions: string[];
  priceTable: { date: string; source: string; modelIdsSource: string };
  files: { read: number; failed: number; unreadableDirs: number };
  /** Records that repeat a call already counted. */
  repeatedRecords: number;
  /** Calls that cover several model requests; each request is counted and priced on its own. */
  multiRequestCalls: number;
  /** Calls whose request breakdown is not usable: every figure unknown. */
  unrecognisedCalls: number;
  /** Model ids without a row in the price table, with their calls. */
  unpricedModels: { model: string; calls: number }[];
  totals: { all: UsageFigures; mainThreads: UsageFigures; workers: UsageFigures };
  /** Newest first. */
  sessions: SessionUsageRow[];
  /** Largest cache read first. */
  workers: UsageRow[];
  todos: TodoUsage;
}

export interface PlanUsageRow extends UsageFigures {
  plan: string;
  /** Workers recorded for it that have calls in this report. */
  workers: number;
  from: string | null;
  to: string | null;
}

export interface TodoUsageRow extends PlanUsageRow {
  todoId: string;
}

/**
 * Split of `totals.all` by the worker record of the kit
 * (`usage/worker-todos.ts`): `plans` + `unattributed` = `totals.all`, and the
 * `rows` of a plan add up to it (peak context is a maximum, not a sum).
 */
export interface TodoUsage {
  /** `unknown`: no call in this report belongs to a recorded worker. */
  status: "ok" | "unknown";
  /** Largest cache read first, like `rows`. */
  plans: PlanUsageRow[];
  rows: TodoUsageRow[];
  /** Main threads, and workers without a record. */
  unattributed: UsageFigures;
  /** Recorded workers without a call in this report: another folder, period or machine. */
  recordedWithoutCalls: number;
  /** Lines of the record that could not be read. */
  unreadableRecordLines: number;
}

const measure = (): Measure => ({ value: null, unknownCalls: 0 });

class Tally {
  readonly figures: UsageFigures = {
    calls: 0,
    unreadableRecords: 0,
    input: measure(),
    cacheRead: measure(),
    cacheWrite: measure(),
    cacheWrite5m: measure(),
    cacheWrite1h: measure(),
    output: measure(),
    peakContext: measure(),
    listPriceUsd: measure(),
  };
  from: number | null = null;
  to: number | null = null;

  add(c: Call): void {
    const f = this.figures;
    f.calls++;
    const { requests } = c;
    for (const field of TOKEN_FIELDS) {
      this.sum(f[field], requests && sumOf(requests, (r) => r[field]));
    }
    this.sum(f.listPriceUsd, requests && sumOf(requests, (r) => requestPriceUsd(r, c)));
    const prompt = requests && peakPrompt(requests);
    if (prompt === null) f.peakContext.unknownCalls++;
    else f.peakContext.value = Math.max(f.peakContext.value ?? 0, prompt);
    if (c.at !== null) {
      this.from = Math.min(this.from ?? c.at, c.at);
      this.to = Math.max(this.to ?? c.at, c.at);
    }
  }

  private sum(m: Measure, v: number | null): void {
    if (v === null) m.unknownCalls++;
    else m.value = (m.value ?? 0) + v;
  }

  period(): { from: string | null; to: string | null } {
    const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
    return { from: iso(this.from), to: iso(this.to) };
  }
}

function projectDirFor(workspace: string, home: string | null | undefined): string | null {
  const opts = home === undefined ? {} : { home };
  const given = claudeProjectDir(workspace, opts);
  if (!given || existsSync(given)) return given;
  try {
    const real = claudeProjectDir(realpathSync(workspace), opts);
    return real && existsSync(real) ? real : given;
  } catch {
    return given;
  }
}

/** Session files of the project folder and, below them, the files of their workers. */
function transcriptFiles(projectDir: string): {
  files: { file: string; worker: boolean }[];
  unreadableDirs: number;
} {
  const out: { file: string; worker: boolean }[] = [];
  let unreadableDirs = 0;
  const walk = (dir: string, depth: number): void => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") unreadableDirs++;
      return;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const file = path.join(dir, entry.name);
      // Dirent types: a symlink is neither, so links are never followed.
      if (entry.isDirectory()) walk(file, depth + 1);
      else if (!entry.isFile()) continue;
      else if (depth === 0 && SESSION_FILE_RE.test(entry.name)) out.push({ file, worker: false });
      else if (depth > 0 && WORKER_FILE_RE.test(entry.name)) out.push({ file, worker: true });
    }
  };
  walk(projectDir, 0);
  return { files: out, unreadableDirs };
}

/**
 * Every complete line of a transcript. Split on `\n` only: `node:readline`
 * also splits on U+2028/U+2029, which JSON allows inside a string. An
 * unterminated last line that does not parse is a write in progress.
 */
async function forEachLine(file: string, onLine: (line: string) => void): Promise<void> {
  const splitter = new LineSplitter(Number.POSITIVE_INFINITY);
  for await (const chunk of createReadStream(file, "utf8")) splitter.feed(chunk, onLine);
  const tail = splitter.end();
  try {
    JSON.parse(tail);
  } catch {
    return;
  }
  onLine(tail);
}

/**
 * Context of a worker as of the last call its transcript holds: the prompt of
 * that call, advisor requests left out. The file is written asynchronously, so
 * the call in progress may be missing. `calls: 0` when none is recorded yet;
 * `tokens: null` when the last call does not say.
 */
export async function lastWorkerContext(
  file: string,
  agentId: string,
): Promise<{ calls: number; tokens: number | null }> {
  const keys = new Set<string>();
  let tokens: number | null = null;
  await forEachLine(file, (line) => {
    if (!line.includes('"assistant"')) return;
    const picked = pickRecord(line, true);
    if (picked.kind === "unreadable") {
      keys.add(UNKNOWN_ID);
      tokens = null;
    }
    if (picked.kind !== "call" || picked.call.agentId !== agentId) return;
    keys.add(picked.key);
    tokens = picked.call.requests && peakPrompt(picked.call.requests);
  });
  return { calls: keys.size, tokens };
}

export interface CollectUsageOptions {
  workspace: string;
  home?: string | null;
  /** Inclusive lower bound of the call time, unix ms. */
  since?: number | null;
  /** Exclusive upper bound of the call time, unix ms. */
  until?: number | null;
}

export async function collectUsage(opts: CollectUsageOptions): Promise<UsageReport> {
  const since = opts.since ?? null;
  const until = opts.until ?? null;
  const inPeriod = (at: number | null): boolean =>
    at === null || ((since === null || at >= since) && (until === null || at < until));

  const projectDir = projectDirFor(opts.workspace, opts.home);
  const { files, unreadableDirs } = projectDir
    ? transcriptFiles(projectDir)
    : { files: [], unreadableDirs: 0 };
  const calls = new Map<string, Call>();
  const unreadable: { sessionId: string; agentId: string | null }[] = [];
  const versions = new Set<string>();
  let failed = 0;
  let repeatedRecords = 0;
  let recognised = 0;

  const visit = (line: string, worker: boolean): void => {
    if (!line.includes('"assistant"')) return;
    const picked = pickRecord(line, worker);
    if (picked.kind === "other") return;
    recognised++;
    if (picked.kind === "synthetic") return;
    const at = picked.kind === "call" ? picked.call.at : picked.at;
    if (!inPeriod(at)) return;
    if (picked.version) versions.add(picked.version);
    // A call without a time cannot be placed in or out of a requested period.
    const undated = at === null && (since !== null || until !== null);
    if (picked.kind === "unreadable" || undated) {
      const { sessionId, agentId } = picked.kind === "call" ? picked.call : picked;
      unreadable.push({ sessionId, agentId });
      return;
    }
    const first = calls.get(picked.key);
    if (first) {
      repeatedRecords++;
      mergeRepeat(first, picked.call);
    } else {
      calls.set(picked.key, picked.call);
    }
  };
  for (const { file, worker } of files) {
    try {
      await forEachLine(file, (line) => visit(line, worker));
    } catch {
      failed++;
    }
  }

  const all = new Tally();
  const mainThreads = new Tally();
  const workersTotal = new Tally();
  const sessions = new Map<string, Tally>();
  const workers = new Map<string, { sessionId: string; agentId: string; tally: Tally }>();
  const record = readWorkerTodos(opts.workspace);
  const unattributed = new Tally();
  const plans = new Map<string, { workers: Set<string>; tally: Tally }>();
  const todos = new Map<
    string,
    { plan: string; todoId: string; workers: Set<string>; tally: Tally }
  >();
  const recordedSeen = new Set<string>();
  const todoTallies = (agentId: string | null): Tally[] => {
    const entry = agentId === null ? undefined : record.byAgent.get(agentId);
    if (agentId === null || !entry) return [unattributed];
    recordedSeen.add(agentId);
    const { plan, todo: todoId } = entry;
    const key = `${plan}\u0000${todoId}`;
    const planRow = plans.get(plan) ?? { workers: new Set<string>(), tally: new Tally() };
    const todoRow = todos.get(key) ?? {
      plan,
      todoId,
      workers: new Set<string>(),
      tally: new Tally(),
    };
    plans.set(plan, planRow);
    todos.set(key, todoRow);
    planRow.workers.add(agentId);
    todoRow.workers.add(agentId);
    return [planRow.tally, todoRow.tally];
  };
  const tallies = (sessionId: string, agentId: string | null): Tally[] => [
    ...sessionTallies(sessionId, agentId),
    ...todoTallies(agentId),
  ];
  const sessionTallies = (sessionId: string, agentId: string | null): Tally[] => {
    let session = sessions.get(sessionId);
    if (!session) {
      session = new Tally();
      sessions.set(sessionId, session);
    }
    if (agentId === null) return [all, mainThreads, session];
    const key = `${sessionId}\u0000${agentId}`;
    let worker = workers.get(key);
    if (!worker) {
      worker = { sessionId, agentId, tally: new Tally() };
      workers.set(key, worker);
    }
    return [all, workersTotal, session, worker.tally];
  };

  let multiRequestCalls = 0;
  let unrecognisedCalls = 0;
  const unpriced = new Map<string, number>();
  for (const call of calls.values()) {
    for (const tally of tallies(call.sessionId, call.agentId)) tally.add(call);
    if (!call.requests) unrecognisedCalls++;
    else if (call.requests.length > 1) multiRequestCalls++;
    for (const model of new Set(call.requests?.map((r) => r.model))) {
      if (hasListPrice(model)) continue;
      unpriced.set(model ?? UNKNOWN_ID, (unpriced.get(model ?? UNKNOWN_ID) ?? 0) + 1);
    }
  }
  for (const { sessionId, agentId } of unreadable) {
    for (const tally of tallies(sessionId, agentId)) tally.figures.unreadableRecords++;
  }

  const workerRows = [...workers.values()].map(
    ({ sessionId, agentId, tally }): UsageRow => ({
      sessionId,
      agentId,
      ...tally.period(),
      ...tally.figures,
    }),
  );
  const workersBySession = new Map<string, number>();
  for (const { sessionId } of workerRows) {
    workersBySession.set(sessionId, (workersBySession.get(sessionId) ?? 0) + 1);
  }
  const byCacheRead = (a: UsageFigures, b: UsageFigures) =>
    (b.cacheRead.value ?? 0) - (a.cacheRead.value ?? 0);
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  const status =
    files.length + unreadableDirs === 0 ? "none" : recognised === 0 ? "unrecognised" : "ok";
  return {
    version: 1,
    harness: "claude-code",
    workspace: opts.workspace,
    projectDir,
    status,
    filter: { since: iso(since), until: iso(until) },
    ...all.period(),
    clientVersions: [...versions].sort((a, b) => a.localeCompare(b, "en", { numeric: true })),
    priceTable: {
      date: LIST_PRICE_DATE,
      source: LIST_PRICE_SOURCE,
      modelIdsSource: LIST_PRICE_MODEL_IDS_SOURCE,
    },
    files: { read: files.length - failed, failed, unreadableDirs },
    repeatedRecords,
    multiRequestCalls,
    unrecognisedCalls,
    unpricedModels: [...unpriced]
      .map(([model, n]) => ({ model, calls: n }))
      .sort((a, b) => b.calls - a.calls),
    totals: {
      all: all.figures,
      mainThreads: mainThreads.figures,
      workers: workersTotal.figures,
    },
    sessions: [...sessions]
      .map(
        ([sessionId, tally]): SessionUsageRow => ({
          sessionId,
          agentId: null,
          workers: workersBySession.get(sessionId) ?? 0,
          ...tally.period(),
          ...tally.figures,
        }),
      )
      .sort((a, b) => (b.to ?? "").localeCompare(a.to ?? "")),
    workers: workerRows.sort(byCacheRead),
    todos: {
      status: recordedSeen.size > 0 ? "ok" : "unknown",
      plans: [...plans]
        .map(
          ([plan, { workers: ids, tally }]): PlanUsageRow => ({
            plan,
            workers: ids.size,
            ...tally.period(),
            ...tally.figures,
          }),
        )
        .sort(byCacheRead),
      rows: [...todos.values()]
        .map(
          ({ plan, todoId, workers: ids, tally }): TodoUsageRow => ({
            plan,
            todoId,
            workers: ids.size,
            ...tally.period(),
            ...tally.figures,
          }),
        )
        .sort(byCacheRead),
      unattributed: unattributed.figures,
      recordedWithoutCalls: [...record.byAgent.keys()].filter((id) => !recordedSeen.has(id)).length,
      unreadableRecordLines: record.unreadableLines,
    },
  };
}
