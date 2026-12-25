import path from "node:path";
import { defineCommand } from "citty";
import {
  collectUsage,
  type Measure,
  type UsageFigures,
  type UsageReport,
} from "../usage/transcript-usage.js";
import { WORKER_TODOS_RELPATH } from "../usage/worker-todos.js";

const DEFAULT_LIMIT = 10;
const HEADERS = [
  "calls",
  "input",
  "cache read",
  "write 5m",
  "write 1h",
  "output",
  "peak context",
  "list-price eq.",
];

const integer = (n: number) => n.toLocaleString("en-US");
const usd = (n: number) =>
  `US$ ${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** `unknown` when nothing is known, `<n>+?` when part of it is not. */
function cell(m: Measure, f: UsageFigures, format: (n: number) => string = integer): string {
  const partial = m.unknownCalls > 0 || f.unreadableRecords > 0;
  if (m.value === null) return partial ? "unknown" : format(0);
  return partial ? `${format(m.value)}+?` : format(m.value);
}

function figureCells(f: UsageFigures): string[] {
  const calls: Measure = { value: f.calls > 0 ? f.calls : null, unknownCalls: 0 };
  return [
    cell(calls, f),
    cell(f.input, f),
    cell(f.cacheRead, f),
    cell(f.cacheWrite5m, f),
    cell(f.cacheWrite1h, f),
    cell(f.output, f),
    cell(f.peakContext, f),
    cell(f.listPriceUsd, f, usd),
  ];
}

function table(labels: string[], rows: string[][]): string[] {
  const header = [...labels, ...HEADERS];
  const all = [header, ...rows];
  const widths = header.map((_, i) => Math.max(...all.map((r) => r[i]?.length ?? 0)));
  return all.map((r) =>
    `  ${r
      .map((c, i) => (i < labels.length ? c.padEnd(widths[i] ?? 0) : c.padStart(widths[i] ?? 0)))
      .join("  ")}`.trimEnd(),
  );
}

const plural = (n: number, noun: string) => `${integer(n)} ${noun}${n === 1 ? "" : "s"}`;
const day = (iso: string | null) => iso?.slice(0, 10) ?? "unknown";
const heading = (title: string, shown: number, total: number) =>
  shown < total ? `${title} (${shown} of ${total}; --limit 0 or --json for all)` : title;

/** Plans with their to-dos, then what no record covers, then the total they add up to. */
function todoLines(report: UsageReport, cut: <T>(rows: T[]) => T[]): string[] {
  const { status, plans, rows, unattributed, recordedWithoutCalls, unreadableRecordLines } =
    report.todos;
  const lines: string[] = [];
  if (status === "unknown") {
    lines.push(
      `To-dos: unknown. ${plural(unattributed.calls, "call")} unattributed: no worker of this report is in the kit's record (agent-kit queue record-worker).`,
    );
  } else {
    const shown = cut(plans);
    lines.push(
      heading("Plans and to-dos, largest cache read first", shown.length, plans.length),
      ...table(
        ["plan, to-do", "workers"],
        [
          ...shown.flatMap((p) => [
            [p.plan, integer(p.workers), ...figureCells(p)],
            ...rows
              .filter((r) => r.plan === p.plan)
              .map((r) => [`  ${r.todoId}`, integer(r.workers), ...figureCells(r)]),
          ]),
          ["unattributed", "", ...figureCells(unattributed)],
          ["all", "", ...figureCells(report.totals.all)],
        ],
      ),
    );
  }
  if (recordedWithoutCalls > 0) {
    lines.push(
      `${plural(recordedWithoutCalls, "recorded worker")} without a call in this report (another folder, period or machine).`,
    );
  }
  if (unreadableRecordLines > 0) {
    lines.push(`${plural(unreadableRecordLines, "line")} of ${WORKER_TODOS_RELPATH} not readable.`);
  }
  return lines;
}

export function renderUsage(report: UsageReport, limit = DEFAULT_LIMIT): string {
  if (report.status === "none") {
    return `No Claude Code transcripts for ${report.workspace} on this machine.`;
  }
  if (report.status === "unrecognised") {
    return `Usage: unknown. No record in a format this version reads, in ${plural(report.files.read, "transcript")} for ${report.workspace}.`;
  }
  const { all, mainThreads, workers } = report.totals;
  const lines = [
    `Claude Code usage for ${report.workspace}`,
    `${day(report.from)} to ${day(report.to)} (UTC) · ${plural(report.sessions.length, "session")} · ${plural(report.workers.length, "worker")} · Claude Code ${report.clientVersions.join(", ") || "unknown"}`,
    "",
    ...table(
      ["Total"],
      [
        ["main threads", ...figureCells(mainThreads)],
        ["workers", ...figureCells(workers)],
        ["all", ...figureCells(all)],
      ],
    ),
  ];
  const cut = <T>(rows: T[]): T[] => (limit === 0 ? rows : rows.slice(0, limit));

  const sessions = cut(report.sessions);
  if (sessions.length > 0) {
    lines.push(
      "",
      heading("Sessions, newest first, workers included", sessions.length, report.sessions.length),
      ...table(
        ["session", "last call", "workers"],
        sessions.map((s) => [
          s.sessionId.slice(0, 8),
          day(s.to),
          integer(s.workers),
          ...figureCells(s),
        ]),
      ),
    );
  }
  const workerRows = cut(report.workers);
  if (workerRows.length > 0) {
    lines.push(
      "",
      heading("Workers, largest cache read first", workerRows.length, report.workers.length),
      ...table(
        ["worker", "session", "last call"],
        workerRows.map((w) => [
          w.agentId ?? "unknown",
          w.sessionId.slice(0, 8),
          day(w.to),
          ...figureCells(w),
        ]),
      ),
    );
  }

  lines.push("", ...todoLines(report, cut));

  lines.push(
    "",
    `List-price equivalent: token list prices of ${report.priceTable.date} (${report.priceTable.source}), global routing, without server tool fees. It is not a bill.`,
  );
  const partial = [
    all.input,
    all.cacheRead,
    all.cacheWrite5m,
    all.cacheWrite1h,
    all.output,
    all.peakContext,
    all.listPriceUsd,
  ].some((m) => m.unknownCalls > 0);
  if (partial || all.unreadableRecords > 0) {
    lines.push("+? marks a figure that leaves out calls whose value is unknown:");
    if (report.unrecognisedCalls > 0) {
      lines.push(
        `  ${plural(report.unrecognisedCalls, "call")} with a request breakdown this version cannot use: every figure unknown.`,
      );
    }
    const noSplit = all.cacheWrite5m.unknownCalls - report.unrecognisedCalls;
    if (noSplit > 0) {
      lines.push(
        `  ${plural(noSplit, "call")} without a complete 5m/1h cache write split (${cell(all.cacheWrite, all)} tokens written in total).`,
      );
    }
    for (const m of report.unpricedModels) {
      lines.push(`  ${plural(m.calls, "call")} on ${m.model}: no list price in this version.`);
    }
    if (all.unreadableRecords > 0) {
      lines.push(`  ${plural(all.unreadableRecords, "record")} in an unknown format.`);
    }
    if (all.listPriceUsd.unknownCalls > 0) {
      lines.push(
        `  In total ${integer(all.listPriceUsd.unknownCalls)} of ${plural(all.calls, "call")} have no price.`,
      );
    }
  }
  const { failed, unreadableDirs } = report.files;
  if (failed + unreadableDirs > 0) {
    lines.push(
      `Incomplete: ${plural(failed, "transcript")} and ${plural(unreadableDirs, "folder")} could not be read in full.`,
    );
  }
  return lines.join("\n");
}

/** Unix ms of a `YYYY-MM-DD` (UTC midnight) or ISO date-time; null when it is neither. */
function parseWhen(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}(T.+)?$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Token counts and list-price equivalent of this folder's Claude Code
 * sessions, from the usage fields of the local transcripts
 * (`usage/transcript-usage.ts`).
 */
export const usageCommand = defineCommand({
  meta: {
    name: "usage",
    description:
      "Token counts, peak context and list-price equivalent of this folder's Claude Code sessions and workers, read locally",
  },
  args: {
    since: {
      type: "string",
      description: "Only calls from this moment on (YYYY-MM-DD, UTC, or an ISO date-time)",
    },
    until: {
      type: "string",
      description: "Only calls before this moment (YYYY-MM-DD, UTC, or an ISO date-time)",
    },
    limit: {
      type: "string",
      description: `Rows per table (default ${DEFAULT_LIMIT}, 0 for all); --json always has all`,
    },
    json: {
      type: "boolean",
      description: "Print the full report as JSON; an unknown figure has value null",
      default: false,
    },
    cwd: {
      type: "string",
      description: "Workspace folder whose sessions to read (default: current directory)",
    },
  },
  async run({ args }) {
    const fail = (message: string) => {
      console.error(message);
      process.exitCode = 1;
    };
    const bounds: { since: number | null; until: number | null } = { since: null, until: null };
    for (const name of ["since", "until"] as const) {
      const value = args[name];
      if (value === undefined) continue;
      bounds[name] = parseWhen(value);
      if (bounds[name] === null) {
        return fail(`--${name} needs YYYY-MM-DD or an ISO date-time, got "${value}".`);
      }
    }
    if (args.limit !== undefined && !/^\d+$/.test(args.limit)) {
      return fail(`--limit needs a whole number, got "${args.limit}".`);
    }
    const workspace = path.resolve(args.cwd || ".");
    const report = await collectUsage({ workspace, ...bounds });
    const limit = args.limit === undefined ? DEFAULT_LIMIT : Number(args.limit);
    process.stdout.write(
      args.json ? `${JSON.stringify(report, null, 2)}\n` : `${renderUsage(report, limit)}\n`,
    );
  },
});
