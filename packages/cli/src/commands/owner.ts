import { realpath } from "node:fs/promises";
import path from "node:path";
import { defineCommand } from "citty";
import { ensureMachineId, readMachineId, resolveMachineFile } from "../installs/machine-id.js";
import { loadContextConfig } from "../lifecycle/context-config.js";
import { collectLiveRoster, formatRosterAge } from "../plan-loop/live-roster.js";
import { runOwnerGit } from "../plan-loop/owner-git.js";
import {
  appendOwnEvent,
  collectOwnersBlock,
  formatOwner,
  OWNERS_BLOCK_TIMEOUT_MS,
  type OwnerContext,
  type OwnerStatus,
  type OwnersBlock,
  OwnerUndecidedError,
  OwnerUsageError,
  type OwnerWriteResult,
  ownerRemoteAvailable,
  parseMachineLabel,
  parseOwnerConfig,
  parseOwnerId,
  parsePlanName,
  parseTakeoverReason,
  type RosterSession,
  readOwnerStatus,
  readOwners,
  rosterSession,
  setOwner,
  unreadableOwners,
} from "../plan-loop/plan-owner.js";
import { readKitEnv } from "../utils/kit-env.js";
import { OWNER_COMMAND } from "../welcome/help-groups.js";

/** Exit codes: 0 done, 1 another owner holds the plan, 2 usage, 3 no owner decision. */
const EXIT = { held: 1, usage: 2, undecided: 3 } as const;

const NO_REMOTE = { status: "disabled", reason: "no remote" } as const;
const NOT_ENABLED = { status: "disabled", reason: "planOwner not configured" } as const;

/** Null outside a git repository. The config of a linked worktree falls back to the main checkout. */
async function ownerContext(cwd: string, session?: string): Promise<OwnerContext | null> {
  const r = await runOwnerGit(
    ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
    { cwd, timeoutMs: 5_000 },
  );
  if (r.failure) throw new OwnerUndecidedError(`git rev-parse: ${r.failure}`);
  const [root, common] = r.stdout.toString("utf8").split("\n");
  if (r.code !== 0 || !root || !common) return null;
  const config = (await loadContextConfig(root)) ?? (await loadContextConfig(path.dirname(common)));
  const sessionId =
    session?.trim() ||
    process.env.CLAUDE_CODE_SESSION_ID?.trim() ||
    readKitEnv("QUEUE_LEASE_SESSION")?.trim() ||
    null;
  return {
    root,
    config: parseOwnerConfig(config),
    machineId: await readMachineId(),
    sessionId: sessionId === null ? null : parseOwnerId(sessionId, "session id"),
  };
}

/**
 * The `owners` block of `sessions --live`: one time budget, never throws. Reads the remote only
 * when `planOwner` is configured.
 */
export async function readOwnersBlock(cwd: string): Promise<OwnersBlock> {
  const deadline = Date.now() + OWNERS_BLOCK_TIMEOUT_MS;
  try {
    const ctx = await ownerContext(cwd);
    if (!ctx?.config.enabled) return { ...NOT_ENABLED, owners: [], undecided: [] };
    return await collectOwnersBlock({ ...ctx, deadline });
  } catch (err) {
    return unreadableOwners(err instanceof Error ? err.message : "unknown error");
  }
}

/** A plan's status; `rosterSession` is set for another session of this machine. */
type StatusRow = OwnerStatus & { rosterSession: RosterSession | null };

/** Adds what this clone's roster says. Information only: it never changes `state`. */
async function withRoster(ctx: OwnerContext, plans: OwnerStatus[]): Promise<StatusRow[]> {
  const local = (s: OwnerStatus) =>
    s.staleAt !== null && !s.self && s.record?.machineId === ctx.machineId ? s.record : null;
  const roster = plans.some(local)
    ? await collectLiveRoster(ctx.root, { listAudit: async () => [] })
    : null;
  return plans.map((s) => {
    const record = local(s);
    return {
      ...s,
      rosterSession: record && roster ? rosterSession(roster, record.sessionId) : null,
    };
  });
}

const ROSTER_TEXT: Record<RosterSession, string> = {
  listed: "its session is in this clone's roster",
  "not listed": "its session is not in this clone's roster, which does not prove that it ended",
  unknown: "this clone's roster cannot tell if its session runs",
};

function formatStatus(s: StatusRow): string {
  const { record } = s;
  const who = record ? formatOwner(record, s.heartbeatAgeSeconds) : "";
  const line =
    s.state === "undecided"
      ? `${s.plan}  undecided (${s.reason}); not free`
      : s.state === "free"
        ? `${s.plan}  free${record ? ` (released ${formatRosterAge(s.heartbeatAgeSeconds)} ago)` : ""}`
        : `${s.plan}  ${s.state}  ${who}${s.reason ? `  (${s.reason})` : ""}${s.self ? "  (this session)" : ""}${s.rosterSession ? `  (${ROSTER_TEXT[s.rosterSession]})` : ""}`;
  const t = s.lastTakeover;
  if (!t?.from) return line;
  const from = t.from.machineLabel ?? t.from.machineId;
  const to = t.machineLabel ?? t.machineId;
  return `${line}\n    last takeover ${t.setAt}: from session ${t.from.sessionId} on ${from} to session ${t.sessionId} on ${to}: ${t.reason}`;
}

function formatWrite(result: OwnerWriteResult, staleAfterHours: number): string {
  const { plan, state, reason, record, heartbeatAgeSeconds, staleAt } = result.view;
  if (result.status === "held" && record) {
    const lines = [`Plan held: ${plan} by ${formatOwner(record, heartbeatAgeSeconds)}.`];
    if (state === "stale") {
      lines.push(`The record is stale (${reason}). To take it: --takeover --reason <text>.`);
    } else if (staleAt) {
      lines.push(
        `Without a new heartbeat it turns stale at ${staleAt} (planOwner.staleAfterHours: ${staleAfterHours}). Until then only its owner can release it.`,
      );
    }
    if (result.conflictRecorded) lines.push("The other push came first; the conflict is recorded.");
    return lines.join("\n");
  }
  if (result.status === "unchanged" || !record) return `Nothing held for ${plan}; it is free.`;
  if (record.event === "release") return `Released: ${plan}`;
  const verb = record.event === "takeover" ? "Taken over" : "Owner set";
  return `${verb}: ${plan} by ${formatOwner(record, heartbeatAgeSeconds)}.`;
}

type CommonArgs = {
  plan?: string;
  json?: boolean;
  session?: string;
  cwd?: string;
  "if-enabled"?: boolean;
};

/** Shared shell of the three subcommands: context, disabled state, errors and exit codes. */
async function runOwner(
  args: CommonArgs,
  needsPlan: boolean,
  body: (ctx: OwnerContext, plan: string | null) => Promise<{ value: unknown; text: string }>,
): Promise<void> {
  const out = (value: unknown, text: string) =>
    process.stdout.write(args.json ? `${JSON.stringify(value, null, 2)}\n` : `${text}\n`);
  try {
    if (needsPlan && !args.plan) throw new OwnerUsageError("Name the plan.");
    const given = path.resolve(args.cwd || ".");
    const ctx = await ownerContext(await realpath(given).catch(() => given), args.session);
    if (args["if-enabled"] && !ctx?.config.enabled) {
      return void out(NOT_ENABLED, `disabled (${NOT_ENABLED.reason})`);
    }
    if (!ctx) throw new OwnerUsageError("Not a git repository.");
    const plan = args.plan ? await parsePlanName(ctx, args.plan) : null;
    if (!(await ownerRemoteAvailable(ctx))) return void out(NO_REMOTE, "disabled (no remote)");
    const { value, text } = await body(ctx, plan);
    out(value, text);
  } catch (err) {
    const undecided = err instanceof OwnerUndecidedError;
    const message = err instanceof Error ? err.message : String(err);
    process.exitCode = undecided ? EXIT.undecided : EXIT.usage;
    const status = undecided ? "undecided" : "error";
    if (args.json) out({ status, reason: message }, "");
    else process.stderr.write(undecided ? `undecided (${message}); not free\n` : `${message}\n`);
  }
}

function writeOutcome(
  ctx: OwnerContext,
  result: OwnerWriteResult,
): { value: unknown; text: string } {
  if (result.status === "held") process.exitCode = EXIT.held;
  return { value: result, text: formatWrite(result, ctx.config.staleAfterHours) };
}

const commonArgs = {
  json: { type: "boolean", description: "Print the result as JSON", default: false },
  session: {
    type: "string",
    description:
      "Owning session id (default: CLAUDE_CODE_SESSION_ID, then the queue lease session)",
  },
  cwd: {
    type: "string",
    description: "Folder inside the repository (default: current directory)",
  },
  "if-enabled": {
    type: "boolean",
    description:
      "Do nothing, without contact with the remote, when config.json has no planOwner block (used by the kit's routines)",
    default: false,
  },
} as const;

const planArg = { type: "positional", description: "Plan name", required: false } as const;

const setCommand = defineCommand({
  meta: {
    name: "set",
    description:
      "Record this session as the plan's owner on the git remote; exit 1 naming the owner when another one holds it",
  },
  args: {
    plan: planArg,
    todo: { type: "string", description: "To-do id in progress" },
    label: {
      type: "string",
      description: "Machine label in the record (default: planOwner.machineLabel; readable by all)",
    },
    takeover: {
      type: "boolean",
      description: "Replace another owner whose record is stale (needs --reason)",
      default: false,
    },
    reason: {
      type: "string",
      description: "Why the plan is taken over (stored on the remote, readable by all)",
    },
    ...commonArgs,
  },
  run: ({ args }) =>
    runOwner(args, true, async (ctx, plan) => {
      if (args.reason && !args.takeover) throw new OwnerUsageError("--reason needs --takeover.");
      const takeoverReason = args.takeover ? parseTakeoverReason(args.reason ?? "") : undefined;
      const todo = args.todo ? parseOwnerId(args.todo, "to-do id") : undefined;
      if (args.label) ctx.config.machineLabel = parseMachineLabel(args.label);
      if (ctx.sessionId) ctx.machineId = await ensureMachineId(resolveMachineFile());
      return writeOutcome(ctx, await setOwner(ctx, plan as string, { todo, takeoverReason }));
    }),
});

const releaseCommand = defineCommand({
  meta: {
    name: "release",
    description: "Release a plan this session owns; exit 1 naming the owner when it is another one",
  },
  args: { plan: planArg, ...commonArgs },
  run: ({ args }) =>
    runOwner(args, true, async (ctx, plan) =>
      writeOutcome(ctx, await appendOwnEvent(ctx, plan as string, "release")),
    ),
});

const statusCommand = defineCommand({
  meta: {
    name: "status",
    description:
      "Show who owns a plan, or every recorded plan, with the last takeover; exit 3 when that cannot be told",
  },
  args: {
    plan: { ...planArg, description: "Plan name (default: every recorded plan)" },
    refresh: {
      type: "boolean",
      description: "Write a heartbeat for plans this session owns (at most one per hour)",
      default: false,
    },
    ...commonArgs,
  },
  run: ({ args }) =>
    runOwner(args, false, async (ctx, plan) => {
      if (args.refresh) {
        if (!ctx.sessionId) throw new OwnerUsageError("--refresh needs --session <id>.");
        const own = (await readOwners(ctx, plan)).filter((v) => v.self && v.state !== "free");
        for (const { plan: name } of own) {
          const result = await appendOwnEvent(ctx, name, "heartbeat");
          if (result.status === "held") process.exitCode = EXIT.held;
        }
      }
      const plans = await withRoster(ctx, await readOwnerStatus(ctx, plan));
      if (plans.some((p) => p.state === "undecided")) process.exitCode = EXIT.undecided;
      return {
        value: { status: "ok", remote: ctx.config.remote, plans },
        text: plans.map(formatStatus).join("\n") || "No plan owner recorded.",
      };
    }),
});

export const ownerCommand = defineCommand({
  meta: {
    name: OWNER_COMMAND,
    description:
      "Record on the git remote which session, on which machine, holds a plan: set, release, status",
  },
  subCommands: { set: setCommand, release: releaseCommand, status: statusCommand },
});
