import { realpath } from "node:fs/promises";
import path from "node:path";
import { defineCommand } from "citty";
import { defaultExec } from "../plan-loop/gate-exit.js";
import { collectLiveRoster } from "../plan-loop/live-roster.js";
import type { ClaimOwner } from "../plan-loop/path-claims.js";
import { createWorkerWorktree, type NewWorktreeResult } from "../plan-loop/worker-worktree.js";
import { resolveClaimOwner } from "./claim.js";

/** The main checkout of the repository `cwd` belongs to (linked worktrees included). */
async function mainCheckout(cwd: string): Promise<string | null> {
  const common = await defaultExec(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd },
  );
  if (common.code === 0 && common.stdout.trim()) {
    const dir = common.stdout.trim();
    if (path.basename(dir) === ".git") return path.dirname(dir);
  }
  const top = await defaultExec("git", ["rev-parse", "--show-toplevel"], { cwd });
  return top.code === 0 && top.stdout.trim() ? top.stdout.trim() : null;
}

export function renderNewWorktree(result: NewWorktreeResult): string {
  const lines: string[] = [];
  for (const c of result.collisions) lines.push(`Skipped ${c.path}: ${c.reason}`);
  if (!result.ok) {
    lines.push(`Worktree not created: ${result.error}`);
    return `${lines.join("\n")}\n`;
  }
  lines.push(`Worktree: ${result.path}`, `Branch: ${result.branch} (from ${result.base})`);
  if (result.buildHint) lines.push(result.buildHint);
  return `${lines.join("\n")}\n`;
}

const newCommand = defineCommand({
  meta: {
    name: "new",
    description:
      "Create a worker worktree named after the plan and to-do on a new branch; never reuses an existing path (one a live process holds is named as the collision)",
  },
  args: {
    plan: {
      type: "string",
      description: "Plan id or basename (names the worktree)",
      required: true,
    },
    todo: { type: "string", description: "To-do id (appended to the name)" },
    base: {
      type: "string",
      description: "Start point (default: origin/staging when it exists, else HEAD)",
    },
    branch: { type: "string", description: "Branch name (default: wt/<plan>-<to-do>)" },
    dir: {
      type: "string",
      description: "Parent directory (default: <repo>-worktrees beside the main checkout)",
    },
    pid: { type: "string", description: "Owning agent session pid (default as agent-kit claim)" },
    session: { type: "string", description: "Owning session id (default as agent-kit claim)" },
    json: { type: "boolean", description: "Print the result as JSON", default: false },
    cwd: {
      type: "string",
      description: "Folder inside the repository (default: current directory)",
    },
  },
  async run({ args }) {
    const given = path.resolve(typeof args.cwd === "string" && args.cwd ? args.cwd : ".");
    const cwd = await realpath(given).catch(() => given);
    const root = await mainCheckout(cwd);
    if (!root) {
      process.stderr.write(`Not a git repository: ${cwd}\n`);
      process.exitCode = 1;
      return;
    }
    let owner: ClaimOwner | null = null;
    try {
      owner = resolveClaimOwner({
        pid: typeof args.pid === "string" ? args.pid : undefined,
        session: typeof args.session === "string" ? args.session : undefined,
      });
    } catch {
      // No agent pid known (an operator terminal): the worktree is still created, unowned.
    }
    const result = await createWorkerWorktree(
      root,
      {
        plan: String(args.plan),
        todo: typeof args.todo === "string" ? args.todo : null,
        base: typeof args.base === "string" ? args.base : null,
        branch: typeof args.branch === "string" ? args.branch : null,
        parent: typeof args.dir === "string" ? path.resolve(cwd, args.dir) : null,
        owner,
      },
      {
        livePids: async (dir) => {
          const roster = await collectLiveRoster(root, { listAudit: async () => [] });
          const resolved = path.resolve(dir);
          return roster.worktrees.find((w) => path.resolve(w.path) === resolved)?.pids ?? [];
        },
      },
    );
    process.stdout.write(
      args.json ? `${JSON.stringify(result, null, 2)}\n` : renderNewWorktree(result),
    );
    if (!result.ok) process.exitCode = 1;
  },
});

export const worktreeCommand = defineCommand({
  meta: {
    name: "worktree",
    description:
      "Worker worktrees owned by the CLI (`new`: create one named after the plan and to-do, never reusing a live one)",
  },
  subCommands: { new: newCommand },
});
