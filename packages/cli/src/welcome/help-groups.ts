/**
 * Grouped root --help for agent-kit (citty lists commands flat by default).
 */

import type { ArgsDef, CommandDef } from "citty";
import { bold, gray, underline } from "kolorist";
import { type CliInvocation, cliCommand } from "../lifecycle/npx-run.js";
import { KIT_VERSION } from "../lifecycle/version.js";
import { shouldUseWelcomeColor } from "./screen.js";
import { SPACE_MARKS, shouldUseVisualMotion, tipAt } from "./visual-kit.js";

/** Name of the plan owner command (ADR 2026-12-19 cross-machine plan owner, decision 1). */
export const OWNER_COMMAND = "owner";

export type HelpGroupId =
  | "start"
  | "setup"
  | "mission"
  | "dashboard"
  | "integrity"
  | "factory"
  | "other";

export interface HelpGroup {
  id: HelpGroupId;
  title: string;
  commands: string[];
  /** Listed only in the kit's own (factory) checkout; the commands still run everywhere. */
  factoryOnly?: boolean;
}

/**
 * Command → group assignment for root help. Chat-only slash flows are omitted.
 * Consumer first-use commands come first; factory-only commands come last and
 * are hidden outside the kit's own checkout.
 */
export const CLI_HELP_GROUPS: HelpGroup[] = [
  {
    id: "start",
    title: "START HERE",
    commands: [
      "install",
      "doctor",
      "status",
      "update",
      "setup-global",
      "dashboard",
      "mission-control",
    ],
  },
  {
    id: "setup",
    title: "SETUP",
    commands: ["init", "installs", "add", "scan", "pi", "models"],
  },
  {
    id: "mission",
    title: "MISSION",
    commands: [
      "handoff",
      "plan-index",
      "run",
      "run-plan",
      "run-plan-all",
      "launch",
      "queue",
      "claim",
      "chat",
      OWNER_COMMAND,
      "worktree",
      "promote",
      "countdown",
      "ground-control",
      "conflicts",
    ],
  },
  {
    id: "dashboard",
    title: "DASHBOARD",
    commands: [
      "dashboard-broadcast",
      "monitors",
      "sessions",
      "usage",
      "outcome-ledger",
      "statusline",
    ],
  },
  {
    id: "integrity",
    title: "INTEGRITY",
    commands: [
      "validate",
      "guard",
      "hook",
      "cursor-awareness",
      "remote-issues",
      "dogfood",
      "diff",
      "contribute",
      "engine-info",
      "commands",
      "paths",
    ],
  },
  {
    id: "factory",
    title: "FACTORY (kit maintainers)",
    commands: ["public-inbound-radar"],
    factoryOnly: true,
  },
];

export interface GroupedRootHelpOptions {
  /** Show factory-only groups (the kit's own checkout). Default false. */
  factory?: boolean;
}

/** Resolve citty `Resolvable<CommandMeta>` (function | Promise | plain object). */
async function resolveCommandMeta(
  meta: CommandDef["meta"] | undefined,
): Promise<{ name?: string; version?: string; description?: string } | undefined> {
  if (meta == null) return undefined;
  const value = typeof meta === "function" ? await meta() : meta;
  return await Promise.resolve(value);
}

async function resolveSubMeta(subCommands: Record<string, unknown>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const [name, raw] of Object.entries(subCommands)) {
    const resolved = typeof raw === "function" ? await raw() : raw;
    const def = resolved as CommandDef | undefined;
    const meta = await resolveCommandMeta(def?.meta);
    out.set(name, meta?.description ?? "");
  }
  return out;
}

/** Root help text: START HERE, then SETUP / MISSION / DASHBOARD / INTEGRITY (FACTORY in the kit checkout). */
export async function renderGroupedRootHelp<T extends ArgsDef = ArgsDef>(
  cmd: CommandDef<T>,
  invocation?: CliInvocation,
  options: GroupedRootHelpOptions = {},
): Promise<string> {
  const color = shouldUseWelcomeColor();
  const u = (s: string) => (color ? underline(bold(s)) : s);
  const g = (s: string) => (color ? gray(s) : s);
  const meta = await resolveCommandMeta(cmd.meta);
  const name = meta?.name ?? "agent-kit";
  const version = meta?.version ?? KIT_VERSION;
  const description =
    meta?.description ??
    "Plan, build and ship with AI coding agents; you confirm every gate (Mission Kit family)";

  const subCommands = (await (typeof cmd.subCommands === "function"
    ? cmd.subCommands()
    : cmd.subCommands)) as Record<string, unknown> | undefined;
  const descriptions = subCommands ? await resolveSubMeta(subCommands) : new Map<string, string>();

  const placed = new Set(CLI_HELP_GROUPS.flatMap((grp) => grp.commands));
  const leftover = [...descriptions.keys()].filter((c) => !placed.has(c)).sort();
  const groups = CLI_HELP_GROUPS.filter((grp) => !grp.factoryOnly || options.factory);
  if (leftover.length > 0) {
    groups.push({ id: "other", title: "OTHER", commands: leftover });
  }

  const lines: string[] = [
    g(`${description} (${name} v${version})`),
    "",
    `${u("USAGE")} \`${name} <command> [OPTIONS]\``,
    "",
  ];

  for (const group of groups) {
    const rows = group.commands.filter((c) => descriptions.has(c));
    if (rows.length === 0) continue;
    lines.push(u(group.title), "");
    const width = Math.max(...rows.map((c) => c.length));
    for (const c of rows) {
      const pad = " ".repeat(width - c.length + 2);
      lines.push(`  ${c}${pad}${descriptions.get(c) ?? ""}`);
    }
    lines.push("");
  }

  const tipMark = shouldUseVisualMotion() ? SPACE_MARKS.star : SPACE_MARKS.tick;
  const tip = tipAt(
    [...version].reduce((n, c) => n + c.charCodeAt(0), 0),
    (sub) => cliCommand(sub, invocation),
  );
  lines.push(
    g(
      `Use \`${cliCommand("<command> --help", invocation)}\` for more information about a command.`,
    ),
    g(
      `Ask questions is Cursor-only. Use \`${cliCommand("run-plan-all", invocation)}\` or \`${cliCommand("run <slash>", invocation)}\` for headless runs: confirmation questions come as numbered lists. \`/git-prod\` stays operator-gated.`,
    ),
    g(`${tipMark} ${tip}`),
    "",
  );
  return lines.join("\n");
}
