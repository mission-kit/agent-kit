/**
 * Auto tier routing (ADR 2026-12-19_model-roles-auto-tier-routing.md): with a
 * `roles.tiers` map, `auto` picks a tier from the next to-do's frontmatter and
 * the first available candidate of that tier's list. Deterministic: plan
 * fields, `git ls-files`, PATH, and the local probes the kit already runs. No
 * model call and no request to a vendor decides anything here.
 *
 * Without a map nothing in this file runs.
 */
import { execFile } from "node:child_process";
import { type BackendId, type GrokTrustFn, readGrokProjectTrust, whichBinary } from "./backends.js";
import { BACKEND_BIN, DETECT_ORDER, detectAgentBackend, type WhichFn } from "./detect.js";
import {
  type AnswerReader,
  askOperator,
  createTerminalAnswerReader,
  HITL_UNANSWERED_EXIT_CODE,
  type HitlPolicy,
  type HitlStop,
} from "./hitl-relay.js";
import { findRunnableLocalModel, parseLocalModelId } from "./local.js";
import { discoverLocalModels, type LocalModelsReport } from "./local-models.js";
import { otherLocalRun } from "./local-runs.js";
import {
  ROLE_CAPABILITIES,
  TIER_NAMES,
  type TierCandidate,
  type TierMap,
  type TierName,
  type TierRecord,
  type TierSubworker,
} from "./model-roles.js";
import { nextOpenTodoId, readPlan, resolveActivePlanPath } from "./plan-state.js";

/** Tier thresholds and allowlist (ADR point 2). */
export const HEAVY_MIN_MAX_TICKS = 3;
export const HEAVY_MIN_SCOPE_FILES = 150;
export const LIGHT_MAX_SCOPE_FILES = 20;
export const LIGHT_WORKER_TYPES: readonly string[] = ["docs-repo", "docs"];

/** Ask-id of the question before a run leaves the local model (fallback item 4). */
export const LEAVE_LOCAL_ASK_ID = "auto-tier-leave-local";
export const WAIT_LABEL = "Wait for the local model";
export const STOP_LABEL = "Stop";
/** Seconds between two probes after `Wait for the local model`. */
export const LOCAL_WAIT_SECONDS = 30;

export interface TodoTierSignals {
  /** The to-do's own `tier:` field, unvalidated. */
  tier?: string;
  workerType?: string;
  maxTicks?: number;
  readScope: string[];
}

const unquote = (v: string) => v.trim().replace(/^(["'])(.*)\1$/, "$2");

function readScopeOf(item: string): string[] {
  const at = /^[ \t]+read_scope:[ \t]*/m.exec(item);
  if (!at) return [];
  const rest = item.slice(at.index + at[0].length);
  if (rest.startsWith("[")) {
    const out: string[] = [];
    // Quoted entries first, so a `]` or `,` inside quotes stays in the entry.
    for (const m of rest.slice(1).matchAll(/"([^"]*)"|'([^']*)'|(\])|([^\s,"'\]][^,\]\n]*)/g)) {
      if (m[3]) break;
      out.push((m[1] ?? m[2] ?? m[4] ?? "").trim());
    }
    return out.filter(Boolean);
  }
  const first = rest.split("\n")[0]?.trim() ?? "";
  if (first && !first.startsWith("#")) return [unquote(first)];
  const out: string[] = [];
  for (const line of rest.split("\n").slice(1)) {
    const m = /^\s+-\s+(.+)$/.exec(line);
    if (!m?.[1]) break;
    out.push(unquote(m[1]));
  }
  return out;
}

/** Tier signals of the next open to-do in the plan frontmatter, or null when there is none. */
export function readTodoTierSignals(planText: string): TodoTierSignals | null {
  const text = planText.replace(/\r\n/g, "\n");
  const id = nextOpenTodoId(text);
  const block = /^---\n([\s\S]*?)\n---/.exec(text)?.[1];
  if (!id || !block) return null;
  const item = block
    .split(/^\s*- id:/m)
    .slice(1)
    .find((i) => unquote(i.split("\n")[0] ?? "") === id);
  if (item === undefined) return null;
  const field = (key: string) => {
    const v = new RegExp(`^[ \\t]+${key}:[ \\t]*([^#\\n]+)`, "m").exec(item)?.[1];
    return v ? unquote(v) : undefined;
  };
  const ticks = Number(field("max_ticks"));
  const tier = field("tier");
  const workerType = field("worker_type");
  return {
    ...(tier ? { tier } : {}),
    ...(workerType ? { workerType } : {}),
    ...(Number.isInteger(ticks) && ticks > 0 ? { maxTicks: ticks } : {}),
    readScope: readScopeOf(item),
  };
}

export type TierChoice =
  | { ok: true; tier: TierName; signal: string }
  | { ok: false; error: string };

/**
 * The tier of a to-do (ADR point 2). `files` is how many tracked files
 * `read_scope` matches, or null when it could not be counted.
 */
export function chooseTier(todo: TodoTierSignals | null, files: number | null): TierChoice {
  if (!todo) return { ok: true, tier: "standard", signal: "no to-do" };
  if (todo.tier !== undefined) {
    const tier = todo.tier.toLowerCase();
    return (TIER_NAMES as readonly string[]).includes(tier)
      ? { ok: true, tier: tier as TierName, signal: "to-do tier field" }
      : {
          ok: false,
          error: `to-do tier must be ${TIER_NAMES.join(", ")} (got ${JSON.stringify(todo.tier)})`,
        };
  }
  if ((todo.maxTicks ?? 0) >= HEAVY_MIN_MAX_TICKS) {
    return { ok: true, tier: "heavy", signal: `max_ticks ${todo.maxTicks}` };
  }
  if (files !== null && files >= HEAVY_MIN_SCOPE_FILES) {
    return { ok: true, tier: "heavy", signal: `read_scope ${files} files` };
  }
  if (
    todo.workerType &&
    LIGHT_WORKER_TYPES.includes(todo.workerType) &&
    (todo.maxTicks ?? 1) <= 1 &&
    files !== null &&
    files <= LIGHT_MAX_SCOPE_FILES
  ) {
    return {
      ok: true,
      tier: "light",
      signal: `worker_type ${todo.workerType}, read_scope ${files} files`,
    };
  }
  return { ok: true, tier: "standard", signal: "no light or heavy signal" };
}

/** Tracked files matched by any `read_scope` glob; null when git could not list one of them. */
export async function countTrackedFiles(
  root: string,
  scope: readonly string[],
): Promise<number | null> {
  const seen = new Set<string>();
  for (const glob of scope) {
    const listed = await new Promise<string | null>((resolve) => {
      execFile(
        "git",
        ["ls-files", "-z", "--", `:(glob)${glob.replace(/^\.\//, "")}`],
        { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 20_000 },
        (err, stdout) => resolve(err ? null : stdout),
      );
    });
    if (listed === null) return null;
    for (const file of listed.split("\0")) if (file) seen.add(file);
  }
  return seen.size;
}

/** Text of the plan the runner resolves, or null (then the `standard` tier applies). */
export async function activePlanText(root: string): Promise<string | null> {
  const plan = await resolveActivePlanPath(root);
  return plan ? readPlan(plan).catch(() => null) : null;
}

export type LossReason = "usage-limit" | "backend-unavailable";

/** Boundaries of the resolver (defaults: PATH, git, `grok inspect`, local discovery). */
export interface TierDeps {
  whichFn?: WhichFn;
  countFiles?: (root: string, scope: readonly string[]) => Promise<number | null>;
  grokTrustFn?: GrokTrustFn;
  localModels?: () => Promise<LocalModelsReport>;
  /** Pid of another kit run on a local model, or null. */
  localBusy?: () => number | null;
}

interface PickBase extends TierRecord {
  backend: BackendId;
  bin: string;
}
export type TierPick =
  | (PickBase & { kind: "run"; warning?: string; confirmed?: boolean })
  /** The pick leaves an unavailable `local` entry: it needs an operator yes first. */
  | (PickBase & { kind: "ask"; reason: string; local: TierCandidate })
  | { kind: "stop"; message: string };

const name = (c: { backend: string; model?: string }) =>
  c.model ? `${c.backend}/${c.model}` : c.backend;

/** Resolves `auto` for one CLI run and remembers what that run lost. */
export class TierRouter {
  private readonly lost = new Map<BackendId, LossReason>();
  private leaveLocal = false;
  private ticked = false;

  constructor(
    private readonly root: string,
    private readonly tiers: TierMap,
    private readonly deps: TierDeps = {},
  ) {}

  /** A tick started: from here on the detect order is never used. */
  tickStarted(): void {
    this.ticked = true;
  }
  /** The backend stopped; it stays unavailable for the rest of this run. */
  markLost(backend: BackendId, reason: LossReason): void {
    this.lost.set(backend, reason);
  }
  confirmLeaveLocal(): void {
    this.leaveLocal = true;
  }
  /** `Wait for the local model`: probe it again instead of holding it as lost. */
  waitForLocal(): void {
    this.lost.delete("local");
  }

  private async choose(planText: string | null): Promise<TierChoice> {
    const todo = planText === null ? null : readTodoTierSignals(planText);
    const files = todo
      ? await (this.deps.countFiles ?? countTrackedFiles)(this.root, todo.readScope)
      : 0;
    return chooseTier(todo, files);
  }

  /** Why a candidate cannot run now (ADR point 3), or its binary. */
  private async probe(c: TierCandidate): Promise<{ bin: string } | { problem: string }> {
    const lost = this.lost.get(c.backend);
    if (lost) return { problem: `${lost} earlier in this run` };
    const bin = await (this.deps.whichFn ?? whichBinary)(BACKEND_BIN[c.backend]);
    if (!bin) return { problem: `${BACKEND_BIN[c.backend]} not found on PATH` };
    if (c.backend === "grok") {
      const { trusted } = await (this.deps.grokTrustFn ?? readGrokProjectTrust)(this.root);
      if (trusted !== true) return { problem: "workspace not trusted in Grok Build" };
    }
    if (c.backend === "local") {
      const parsed = parseLocalModelId(c.model);
      if (!parsed.ok) return { problem: parsed.message };
      const busy = (this.deps.localBusy ?? otherLocalRun)();
      if (busy !== null) return { problem: `another kit run (pid ${busy}) uses a local model` };
      try {
        const whichFn = this.deps.whichFn;
        const report = await (
          this.deps.localModels ?? (() => discoverLocalModels(whichFn ? { whichFn } : {}))
        )();
        const found = findRunnableLocalModel(parsed.id, report);
        if (!found.ok) {
          const listed = report.models.find((m) => m.id === parsed.id);
          return { problem: listed ? (listed.reason ?? listed.state) : "not in agent-kit models" };
        }
      } catch (err) {
        return { problem: `local models could not be listed: ${String(err)}` };
      }
    }
    return { bin };
  }

  /** Tier and candidate for a session on this plan text (null = no to-do to read). */
  async pick(planText: string | null): Promise<TierPick> {
    const choice = await this.choose(planText);
    if (!choice.ok) return { kind: "stop", message: choice.error };
    const { tier, signal } = choice;
    const list = this.tiers[tier] ?? [];
    const skipped: { candidate: TierCandidate; problem: string }[] = [];
    for (const candidate of list) {
      const probed = await this.probe(candidate);
      if ("problem" in probed) {
        skipped.push({ candidate, problem: probed.problem });
        continue;
      }
      const from =
        [...skipped].reverse().find((s) => this.lost.has(s.candidate.backend)) ??
        skipped[0] ??
        undefined;
      const model = ROLE_CAPABILITIES[candidate.backend].workerModel ? candidate.model : undefined;
      const base: PickBase = {
        tier,
        signal,
        backend: candidate.backend,
        bin: probed.bin,
        ...(model ? { model } : {}),
        ...(from
          ? {
              fallbackFrom: `${name(from.candidate)}: ${this.lost.get(from.candidate.backend) ?? "backend-unavailable"}`,
            }
          : {}),
      };
      const local = skipped.find((s) => s.candidate.backend === "local");
      if (!local || candidate.backend === "local") return { kind: "run", ...base };
      if (this.leaveLocal) return { kind: "run", ...base, confirmed: true };
      return { kind: "ask", ...base, reason: local.problem, local: local.candidate };
    }

    const checked = list.length
      ? skipped.map((s) => `${name(s.candidate)} (${s.problem})`).join(", ")
      : "no candidate is mapped";
    // Selection tie-break (ADR point 9): only when the run starts, and never
    // for a list that names `local` or `openrouter`.
    if (this.ticked || list.some((c) => c.backend === "local" || c.backend === "openrouter")) {
      return {
        kind: "stop",
        message: `tier ${tier} (${signal}) has no available candidate: ${checked}`,
      };
    }
    const detected = await detectAgentBackend("auto", this.deps.whichFn);
    if (!detected.ok) {
      return {
        kind: "stop",
        message: `tier ${tier} (${signal}) has no available candidate: ${checked}. ${detected.message}`,
      };
    }
    return {
      kind: "run",
      tier,
      signal,
      backend: detected.id,
      bin: detected.bin,
      warning: `tier ${tier} has no available candidate: ${checked}; using the detect order (${DETECT_ORDER.join(", ")}): ${detected.id}`,
    };
  }

  /**
   * What `subworker: auto` resolves to (ADR point 5): the `subworker` field of
   * the first available candidate of the tier on the worker's own backend.
   * The worker runs there, so its binary is present; only a loss can skip it.
   */
  async subworkerFor(backend: BackendId, planText: string | null): Promise<TierSubworker> {
    const choice = await this.choose(planText);
    const tier = choice.ok ? choice.tier : "standard";
    if (!choice.ok || this.lost.has(backend)) return { tier };
    const model = this.tiers[tier]?.find((c) => c.backend === backend)?.subworker;
    return { tier, ...(model ? { model } : {}) };
  }
}

/** The `fallback:` status line of a switch, or null when the pick left nothing behind. */
export function describeFallback(pick: TierPick & { kind: "run" }, unit = "tick"): string | null {
  if (!pick.fallbackFrom) return null;
  const head = pick.confirmed ? `local model unavailable (${pick.fallbackFrom}); confirmed` : null;
  const spends = pick.backend === "local" ? "" : `; spends the ${pick.backend} account`;
  const lead = head ? `${head}:` : `${pick.fallbackFrom};`;
  return `fallback: ${lead} next ${unit} runs on ${name(pick)} (tier ${pick.tier} fallback${spends})`;
}

export interface ConfirmTierOptions {
  policy: HitlPolicy;
  isTTY?: boolean;
  readAnswer?: AnswerReader;
  write?: (text: string) => void;
  checkIn?: () => string | null;
  say: (line: string, level?: "info" | "warn") => void;
  sleep?: (ms: number) => Promise<void>;
  /** Polled while waiting for the local model; a reason ends the wait. */
  interrupted?: () => Promise<string | null>;
}

export type ConfirmedPick =
  | { kind: "run"; pick: TierPick & { kind: "run" } }
  /** No candidate is left, or a to-do field is malformed. */
  | { kind: "stop"; message: string }
  /** The question was not answered with a switch: no reply channel, `Stop`, or a closed gate. */
  | { kind: "unconfirmed"; message: string; stop: HitlStop }
  | { kind: "interrupted"; reason: string };

/**
 * Resolve a session's pick and, when it leaves an unavailable local model, ask
 * first (fallback item 4). No reply channel means no switch; no timeout and no
 * default answers the question. One yes covers the rest of this CLI run.
 */
export async function resolveConfirmedPick(
  router: TierRouter,
  planText: () => Promise<string | null>,
  opts: ConfirmTierOptions,
): Promise<ConfirmedPick> {
  let waiting = false;
  const isTTY = opts.isTTY ?? Boolean(process.stdin.isTTY);
  // The wait has no time limit, so only a person at this terminal can choose it.
  const canWait = opts.policy === "prompt" && isTTY;
  while (true) {
    const pick = await router.pick(await planText());
    if (pick.kind === "stop") return pick;
    if (pick.kind === "run") return { kind: "run", pick };
    if (!waiting) {
      const next = name(pick);
      const question = `${name(pick.local)} is unavailable (${pick.reason}). Next in tier ${pick.tier}: ${next}; it spends the ${pick.backend} account`;
      opts.say(`fallback: ${question}. Question: ${LEAVE_LOCAL_ASK_ID}`, "warn");
      const switchLabel = `Switch to ${next} for this run`;
      const asked = await askOperator(
        {
          askId: LEAVE_LOCAL_ASK_ID,
          labels: canWait ? [switchLabel, WAIT_LABEL, STOP_LABEL] : [switchLabel, STOP_LABEL],
          detection: "sentinel",
        },
        {
          policy: opts.policy,
          isTTY,
          readAnswer: opts.readAnswer ?? createTerminalAnswerReader(),
          write: opts.write ?? ((text) => process.stdout.write(text)),
          ...(opts.checkIn ? { checkIn: opts.checkIn } : {}),
        },
      );
      const pending = `local model unavailable, no switch to ${next}; pending question ${LEAVE_LOCAL_ASK_ID}: ${question}`;
      if (asked.kind === "stop") {
        return {
          kind: "unconfirmed",
          message: `${pending} (${asked.stop.message})`,
          stop: asked.stop,
        };
      }
      opts.say(asked.stamp.line);
      if (asked.stamp.label === switchLabel) {
        router.confirmLeaveLocal();
        continue;
      }
      if (asked.stamp.label !== WAIT_LABEL) {
        const message = `stopped-by-operator: gate ${LEAVE_LOCAL_ASK_ID} (${asked.stamp.label})`;
        return {
          kind: "unconfirmed",
          message,
          stop: {
            askId: LEAVE_LOCAL_ASK_ID,
            cause: "cancel",
            message,
            exitCode: HITL_UNANSWERED_EXIT_CODE,
          },
        };
      }
      waiting = true;
      router.waitForLocal();
      opts.say(
        `Waiting for ${name(pick.local)}: checked every ${LOCAL_WAIT_SECONDS} s until it can run, with no time limit. Ctrl+C stops the run.`,
      );
      continue;
    }
    const reason = (await opts.interrupted?.()) ?? null;
    if (reason) return { kind: "interrupted", reason };
    await (opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms))))(
      LOCAL_WAIT_SECONDS * 1000,
    );
  }
}
