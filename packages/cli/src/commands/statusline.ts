/**
 * `agent-kit statusline`: the Claude Code `statusLine` command. Reads the
 * session JSON on stdin and prints `<plan> · <done>/<total> · <state>` with
 * the state colored (plan-loop/statusline.ts). Fail-open: any error prints an
 * empty line and exits 0, so the prompt is never blocked. Read-only, no
 * network (ADR 2026-08-13 Amend 2026-12-20 point 2).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { defineCommand } from "citty";
import { HANDOFF_REL, namedPlanCandidatePaths } from "../plan-index/plan-index.js";
import { GATE_EXIT_MARKER_RELPATH } from "../plan-loop/gate-exit.js";
import { inspectQueueLease } from "../plan-loop/queue-lease.js";
import {
  deriveStatuslineView,
  formatStatusline,
  type StatuslineInput,
  statuslineRootFromStdin,
} from "../plan-loop/statusline.js";

/** How long to wait for stdin before rendering without it. */
const STDIN_WAIT_MS = 500;

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Pending gate-exit tickets; 0 when the marker is absent or unreadable. */
export function countPendingGates(raw: string | null): number {
  if (!raw) return 0;
  try {
    const parsed = JSON.parse(raw) as { pending?: unknown };
    return Array.isArray(parsed.pending) ? parsed.pending.length : 0;
  } catch {
    return 0;
  }
}

function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const finish = () => {
      clearTimeout(timer);
      process.stdin.pause();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const timer = setTimeout(finish, STDIN_WAIT_MS);
    process.stdin.on("data", (c: Buffer) => chunks.push(c));
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

/** The line for a project root; empty string when there is nothing to show. */
export function renderStatuslineFor(
  root: string,
  opts: { sessionName?: string | null; color: boolean },
): string {
  const lease = inspectQueueLease(root);
  const input: StatuslineInput = {
    handoff: readText(path.join(root, HANDOFF_REL)) ?? "",
    readPlan: (file) => {
      for (const candidate of namedPlanCandidatePaths(root, file)) {
        const text = readText(candidate);
        if (text !== null) return text;
      }
      return null;
    },
    lease: lease.kind === "held" && lease.orphan ? "orphan" : lease.kind,
    pendingGates: countPendingGates(readText(path.join(root, GATE_EXIT_MARKER_RELPATH))),
    sessionName: opts.sessionName ?? null,
  };
  const view = deriveStatuslineView(input);
  return view ? formatStatusline(view, opts.color) : "";
}

export const statuslineCommand = defineCommand({
  meta: {
    name: "statusline",
    description:
      "Claude Code statusLine command: one colored line with the plan, its to-do count and the run state (reads stdin JSON; prints an empty line on any error)",
  },
  args: {
    cwd: {
      type: "string",
      description:
        "Project root (default: workspace.project_dir from stdin, then the current directory)",
      default: "",
    },
  },
  async run({ args }) {
    let line = "";
    try {
      const stdin = statuslineRootFromStdin(await readStdin());
      const root = path.resolve(String(args.cwd || "") || stdin.root || process.cwd());
      const color = !process.env.NO_COLOR;
      line = renderStatuslineFor(root, { sessionName: stdin.sessionName, color });
    } catch {
      line = "";
    }
    process.stdout.write(`${line}\n`);
    process.exitCode = 0;
  },
});
