/**
 * `agent-kit launch [plan] [--all] [--harness <id>]`: start an interactive
 * agent session that runs `/run-plan` (or `/run-plan-all`) as its first
 * prompt (ADR 2026-08-13 Amend 2026-12-20 points 1 and 4).
 *
 * - claude (default): named after the plan, with Remote Control on.
 * - pi: named after the plan (`--name`); the kit pi extension expands the
 *   command and shows the run state in pi's footer. No remote control. Never
 *   runs pi's `/share` (ADR 2026-11-28 pi surface, Amend 2026-12-21).
 * - codex: the Codex CLI with a pointer to the kit command file as its first
 *   prompt (the kit's Codex skills exist only where `install --codex` wrote them). No name, remote control or status
 *   line at launch; the experimental `codex remote-control` daemon is not used.
 * - grok: the Grok Build TUI with `/run-plan` as its first prompt, read from
 *   the Claude Code command adapter in a folder Grok Build trusts (same
 *   preconditions as the headless grok backend). No name, remote control or
 *   status line at launch.
 *
 * Each harness starts with what it supports; one line names what it lacks.
 *
 * Not a tick backend: the session is the operator's, stdio is inherited and
 * nothing under `.claude/` is written. Headless runs stay on `run-plan`,
 * `run-plan-all` and `run <slash>`.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { defineCommand } from "citty";
import { KIT_PACKAGE_NAME } from "../lifecycle/version.js";
import {
  extractHandoffNamedPlans,
  HANDOFF_REL,
  namedPlanCandidatePaths,
} from "../plan-index/plan-index.js";
import {
  CLAUDE_NESTED_SESSION_KEYS,
  type GrokTrustFn,
  mergeChildEnv,
  missingClaudeAdapter,
  readGrokProjectTrust,
  whichBinary,
} from "../plan-loop/backends.js";
import {
  CLAUDE_LAUNCH_MIN_VERSION,
  compareVendorVersions,
  parseVendorVersion,
} from "../plan-loop/vendor-cli-pins.js";
import { KIT_PATHS } from "../utils/kit-paths.js";
import { logger } from "../utils/logger.js";
import { defaultPiRunner, type PiRunner, parsePiList, sourcesForPackage } from "./pi.js";

const PLAN_SUFFIX = ".plan.md";

export interface LaunchTarget {
  /** Session name and Remote Control name. */
  label: string;
  /** First prompt of the session. */
  slash: "/run-plan" | "/run-plan-all";
  /** Plan basename (`<stem>.plan.md`) for `/run-plan`; null for `/run-plan-all`. */
  plan: string | null;
}

export type LaunchTargetResult =
  { ok: true; target: LaunchTarget } | { ok: false; message: string };

/** `foo`, `foo.plan.md` or `.cursor/plans/foo.plan.md` -> `foo.plan.md`; null when not a plan name. */
export function normalizePlanArg(arg: string): string | null {
  const base = path.basename(arg.trim());
  if (!base) return null;
  const file = base.endsWith(PLAN_SUFFIX) ? base : `${base}${PLAN_SUFFIX}`;
  return /^[A-Za-z0-9._-]+\.plan\.md$/i.test(file) ? file : null;
}

/** `foo.plan.md` -> `foo`. */
export function planStem(file: string): string {
  return file.endsWith(PLAN_SUFFIX) ? file.slice(0, -PLAN_SUFFIX.length) : file;
}

/**
 * What to launch, from the HANDOFF text. `/run-plan` runs the HANDOFF `Plan`
 * field, so a plan argument must name that plan: a different one would label
 * the session with a plan it does not run. `--all` names the session after
 * the queue command and the repository, without spaces (process lists and
 * `agent-kit sessions` split argv on whitespace).
 */
export function resolveLaunchTarget(opts: {
  handoff: string;
  root: string;
  plan?: string;
  all: boolean;
  planExists: (file: string) => boolean;
}): LaunchTargetResult {
  const planArg = (opts.plan ?? "").trim();
  if (opts.all) {
    if (planArg) {
      return {
        ok: false,
        message:
          "--all runs the whole queue: drop the plan argument (the status line shows the current plan).",
      };
    }
    return {
      ok: true,
      target: {
        label: `run-plan-all-${path.basename(opts.root).replace(/\s+/g, "-")}`,
        slash: "/run-plan-all",
        plan: null,
      },
    };
  }
  const active = extractHandoffNamedPlans(opts.handoff).active;
  let plan: string;
  if (planArg) {
    const file = normalizePlanArg(planArg);
    if (!file) return { ok: false, message: `Not a plan name: ${planArg}` };
    if (!opts.planExists(file)) {
      return {
        ok: false,
        message: `No plan ${file} under ${KIT_PATHS.contract.plans}/ (or plans/archive/).`,
      };
    }
    if (file !== active) {
      return {
        ok: false,
        message: `/run-plan runs the HANDOFF Plan field (${active ?? "none"}), not ${file}. Activate ${file} first (HANDOFF Plan field), or run \`agent-kit launch\` without a plan.`,
      };
    }
    plan = file;
  } else {
    if (!active) {
      return {
        ok: false,
        message:
          "HANDOFF names no active plan (`- **Plan:**`). Activate one first, or use `agent-kit launch --all` for the run queue.",
      };
    }
    if (!opts.planExists(active)) {
      return {
        ok: false,
        message: `HANDOFF Plan ${active} is not under ${KIT_PATHS.contract.plans}/ (or plans/archive/).`,
      };
    }
    plan = active;
  }
  return { ok: true, target: { label: planStem(plan), slash: "/run-plan", plan } };
}

/** Harnesses `agent-kit launch` can start. */
export const LAUNCH_HARNESSES = ["claude", "pi", "codex", "grok"] as const;
export type LaunchHarness = (typeof LAUNCH_HARNESSES)[number];

/** What a harness can do at launch (ADR 2026-08-13 Amend 2026-12-20 point 4 matrix). */
export interface LaunchCapabilities {
  /** The session is named after the plan at launch. */
  sessionName: boolean;
  /** The session is reachable from another device from the first turn. */
  remoteControl: boolean;
  /** The harness can show the kit run state (status line or footer). */
  statusLine: boolean;
}

export const LAUNCH_CAPABILITIES: Record<LaunchHarness, LaunchCapabilities> = {
  claude: { sessionName: true, remoteControl: true, statusLine: true },
  // Footer through the kit pi extension (ctx.ui.setStatus); pi has no remote control.
  pi: { sessionName: true, remoteControl: false, statusLine: true },
  // Codex CLI 0.179.0: no name flag (`/rename` is typed only), `remote-control` is an
  // experimental daemon, `tui.status_line` lists built-in items and runs no command.
  codex: { sessionName: false, remoteControl: false, statusLine: false },
  // Grok Build 2.0.13: no name, title or remote flag (`--resume` matches a title);
  // no status surface found.
  grok: { sessionName: false, remoteControl: false, statusLine: false },
};

/** `--harness` value -> harness id; null when unknown. */
export function parseLaunchHarness(raw: unknown): LaunchHarness | null {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!value) return "claude";
  return (LAUNCH_HARNESSES as readonly string[]).includes(value) ? (value as LaunchHarness) : null;
}

const CAPABILITY_WORDS: Record<keyof LaunchCapabilities, string> = {
  sessionName: "session name",
  remoteControl: "remote control",
  statusLine: "status line",
};

/** One line naming what the harness cannot do at launch; null when nothing is missing. */
export function missingCapabilitiesLine(harness: LaunchHarness): string | null {
  const caps = LAUNCH_CAPABILITIES[harness];
  const missing = (Object.keys(CAPABILITY_WORDS) as (keyof LaunchCapabilities)[])
    .filter((key) => !caps[key])
    .map((key) => CAPABILITY_WORDS[key]);
  if (missing.length === 0) return null;
  return `${harness}: started without ${missing.join(", ")} (not supported by this harness at launch).`;
}

/**
 * Prompt that stands in for a kit slash command on a harness that does not
 * load the kit commands: points at the source of truth, then the slash
 * verbatim. Interactive wording (the operator answers in the session).
 */
export function interactiveSlashPointer(name: string, host: string): string {
  return [
    `Read \`${KIT_PATHS.kit.commands}/${name}.md\` now and follow that contract exactly — it is the source of truth for /${name}; this paragraph is only a thin adapter for ${host} (interactive session).`,
    "",
    `Adapter rules (${host}, interactive):`,
    `- Ask questions is unavailable here: print one line \`HITL_GATE: <ask-id> | <label 1> | <label 2> | ...\` immediately followed by the same labels as one numbered list, one list per message, then end your turn and WAIT for the operator's answer (ask-id and labels: \`${KIT_PATHS.kit.skillsCore}/hitl-gates/SKILL.md\`).`,
    "- Skip or cancel means stop.",
    "- Never `/git-prod` without an explicit operator yes.",
    "- Do not clone Cursor hooks or invent behavior beyond the SoT file.",
    "",
    `/${name}`,
  ].join("\n");
}

/** Relative path of the kit command file behind a slash (`/run-plan` -> `.cursor/commands/run-plan.md`). */
export function slashSourcePath(slash: string): string {
  return path.join(KIT_PATHS.kit.commands, `${slash.replace(/^\//, "")}.md`);
}

export type PointerLaunchPrompt = { ok: true; prompt: string } | { ok: false; message: string };

/** Pointer prompt for a harness that loads no kit commands; fails closed without the command file. */
export function pointerLaunchPrompt(opts: {
  root: string;
  slash: LaunchTarget["slash"];
  host: string;
  sourceExists?: (file: string) => boolean;
}): PointerLaunchPrompt {
  const rel = slashSourcePath(opts.slash);
  const exists = opts.sourceExists ?? ((file: string) => existsSync(path.join(opts.root, file)));
  if (!exists(rel)) {
    return {
      ok: false,
      message: `${rel} is missing, so ${opts.host} has no ${opts.slash} contract to follow. Install the kit (\`agent-kit install\`) and retry.`,
    };
  }
  return { ok: true, prompt: interactiveSlashPointer(opts.slash.replace(/^\//, ""), opts.host) };
}

export type PiLaunchPrompt =
  { ok: true; prompt: string; bridge: boolean; warning?: string } | { ok: false; message: string };

/**
 * First prompt for pi. With the kit pi extension in pi's user packages the
 * slash is a prompt template (and the footer shows the run state); without it
 * the slash would reach the model as plain text, so the prompt points at the
 * command file instead. `pi list` hides project (`--local`) packages, so a
 * miss is a warning, never an install (ADR 2026-11-28 point 4).
 */
export async function resolvePiLaunchPrompt(opts: {
  root: string;
  slash: LaunchTarget["slash"];
  run?: PiRunner;
  packageName?: string;
  sourceExists?: (file: string) => boolean;
}): Promise<PiLaunchPrompt> {
  const run = opts.run ?? defaultPiRunner;
  const listed = await run(["list"]);
  const user = listed.code === 0 ? parsePiList(listed.stdout).user : [];
  if (sourcesForPackage(user, opts.packageName ?? KIT_PACKAGE_NAME).length > 0) {
    return { ok: true, prompt: opts.slash, bridge: true };
  }
  const rel = slashSourcePath(opts.slash);
  const exists = opts.sourceExists ?? ((file: string) => existsSync(path.join(opts.root, file)));
  if (!exists(rel)) {
    return {
      ok: false,
      message: `${rel} is missing and the Agent Kit pi extension is not in pi's user packages, so pi has no ${opts.slash} contract. Install the kit (\`agent-kit install\`) and the extension (\`agent-kit pi install\`), then retry.`,
    };
  }
  return {
    ok: true,
    prompt: interactiveSlashPointer(opts.slash.replace(/^\//, ""), "pi"),
    bridge: false,
    warning:
      "pi: the Agent Kit extension is not in pi's user packages (`agent-kit pi install`), so the session starts from a pointer to the command file and shows no status footer. Ignore this if you installed it with --local.",
  };
}

/** `pi` argv: session named after the label, then the first prompt after `--`. */
export function buildPiLaunchArgv(label: string, prompt: string): string[] {
  return ["--name", label, "--", prompt];
}

/** `codex` argv: the first prompt only (no name or remote flag at launch). */
export function buildCodexLaunchArgv(prompt: string): string[] {
  return [prompt];
}

/** `grok` argv: the slash as the first prompt of the interactive TUI (no name or remote flag). */
export function buildGrokLaunchArgv(slash: string): string[] {
  return [slash];
}

/**
 * Grok Build reads the slash from the Claude Code command adapter, and only in
 * a folder it trusts; otherwise the slash reaches the model as literal text.
 * Same preconditions as the headless grok backend. Returns the refusal, or null.
 */
export async function grokLaunchError(opts: {
  root: string;
  slash: LaunchTarget["slash"];
  trustFn?: GrokTrustFn;
  adapterMissing?: (root: string, slash: string) => Promise<string | null>;
}): Promise<string | null> {
  const adapter = await (opts.adapterMissing ?? missingClaudeAdapter)(opts.root, opts.slash);
  if (adapter) {
    return `${adapter} is missing, so Grok Build would send ${opts.slash} as literal text. Generate the Claude Code adapters with \`agent-kit install --claude\` (Grok Build reads them) and retry.`;
  }
  const { trusted, reason } = await (opts.trustFn ?? readGrokProjectTrust)(opts.root);
  if (trusted === true) return null;
  const why =
    trusted === false
      ? "Grok Build does not trust this folder"
      : `could not confirm that Grok Build trusts this folder (${reason ?? "unknown"})`;
  return `${why}, so it would skip the project's commands and send ${opts.slash} as literal text. Run \`grok --trust\` in the folder once (a persistent grant that also enables its project hooks and MCP servers) and retry.`;
}

/** `claude` argv for an interactive, named, Remote Control session. */
export function buildLaunchArgv(target: Pick<LaunchTarget, "label" | "slash">): string[] {
  return ["--name", target.label, "--remote-control", target.label, target.slash];
}

export type LaunchVersionCheck =
  { ok: true; version: string | null; warning?: string } | { ok: false; message: string };

/** Floor check for the launcher flags; an unreadable version warns and continues. */
export function checkLaunchVersion(raw: string | null): LaunchVersionCheck {
  const version = parseVendorVersion("claude", raw);
  if (!version) {
    return {
      ok: true,
      version: null,
      warning: `could not read \`claude --version\`; agent-kit launch needs claude >= ${CLAUDE_LAUNCH_MIN_VERSION} (--name, --remote-control). Continuing.`,
    };
  }
  if (compareVendorVersions(version, CLAUDE_LAUNCH_MIN_VERSION) < 0) {
    return {
      ok: false,
      message: `claude ${version} is older than ${CLAUDE_LAUNCH_MIN_VERSION}, the oldest version known to accept --name and --remote-control. Run \`claude update\` and retry.`,
    };
  }
  return { ok: true, version };
}

/** Child env: the caller's env minus the markers that make claude treat itself as a nested session. */
export function launchChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const key of CLAUDE_NESTED_SESSION_KEYS) delete out[key];
  return out;
}

/** POSIX shell quoting for the `--dry-run` line. */
export function shellQuoteArg(arg: string): string {
  return /^[A-Za-z0-9_./=:-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
}

function readClaudeVersion(bin: string): string | null {
  try {
    return execFileSync(bin, ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 15_000,
    });
  } catch {
    return null;
  }
}

/** Notes go to stderr so `--dry-run` stdout stays the command line only. */
function note(line: string): void {
  process.stderr.write(`${line}\n`);
}

/** Runs the interactive child with the terminal; resolves to its exit code. */
function runInteractive(bin: string, argv: string[], cwd: string): Promise<number> {
  return new Promise((resolve) => {
    // Ctrl-C reaches the whole foreground group; the child decides what it means.
    const ignore = () => {};
    process.on("SIGINT", ignore);
    const child = spawn(bin, argv, { cwd, stdio: "inherit", env: launchChildEnv(mergeChildEnv()) });
    child.on("error", (err) => {
      process.off("SIGINT", ignore);
      logger.error(`could not start ${bin}: ${err.message}`);
      resolve(1);
    });
    child.on("exit", (code, signal) => {
      process.off("SIGINT", ignore);
      resolve(code ?? (signal ? 128 + 2 : 1));
    });
  });
}

export const launchCommand = defineCommand({
  meta: {
    name: "launch",
    description:
      "Start an interactive /run-plan (or --all: /run-plan-all) session named after the plan: Claude Code with Remote Control on (default), or --harness pi|codex|grok",
  },
  args: {
    plan: {
      type: "positional",
      required: false,
      description: "Plan basename; must be the HANDOFF Plan field (default: that field)",
    },
    all: {
      type: "boolean",
      description: "Launch /run-plan-all instead, named after the repository",
      default: false,
    },
    harness: {
      type: "string",
      description: `Agent harness: ${LAUNCH_HARNESSES.join(", ")} (default: claude)`,
      default: "claude",
    },
    cwd: {
      type: "string",
      description: "Project root (default: current directory)",
      default: process.cwd(),
    },
    "dry-run": {
      type: "boolean",
      description: "Print the harness command line and exit without starting it",
      default: false,
    },
  },
  async run({ args }) {
    const harness = parseLaunchHarness(args.harness);
    if (!harness) {
      logger.error(
        `Unknown harness: ${String(args.harness)}. Supported: ${LAUNCH_HARNESSES.join(", ")}.`,
      );
      process.exitCode = 1;
      return;
    }
    const root = path.resolve(String(args.cwd));
    let handoff = "";
    try {
      handoff = readFileSync(path.join(root, HANDOFF_REL), "utf8");
    } catch {
      handoff = "";
    }
    const resolved = resolveLaunchTarget({
      handoff,
      root,
      plan: typeof args.plan === "string" ? args.plan : undefined,
      all: Boolean(args.all),
      planExists: (file) => namedPlanCandidatePaths(root, file).some((p) => existsSync(p)),
    });
    if (!resolved.ok) {
      logger.error(resolved.message);
      process.exitCode = 1;
      return;
    }
    if (harness !== "claude") {
      await launchHarness(harness, resolved.target, root, Boolean(args["dry-run"]));
      return;
    }
    const argv = buildLaunchArgv(resolved.target);
    if (args["dry-run"]) {
      process.stdout.write(`${["claude", ...argv].map(shellQuoteArg).join(" ")}\n`);
      return;
    }
    const bin = await whichBinary("claude");
    if (!bin) {
      logger.error("claude is not on PATH. Install Claude Code, then retry.");
      process.exitCode = 1;
      return;
    }
    const version = checkLaunchVersion(readClaudeVersion(bin));
    if (!version.ok) {
      logger.error(version.message);
      process.exitCode = 1;
      return;
    }
    if (version.warning) logger.warn(version.warning);
    process.exitCode = await runInteractive(bin, argv, root);
  },
});

/** A non-claude launch, ready to print or run. */
export type HarnessLaunch =
  | { ok: true; bin: string; argv: string[]; notes: string[]; installHint: string }
  | { ok: false; message: string };

/** Argv and notes for a non-claude harness; no process is started. */
export async function prepareHarnessLaunch(
  harness: Exclude<LaunchHarness, "claude">,
  target: LaunchTarget,
  root: string,
  deps: {
    piRun?: PiRunner;
    sourceExists?: (file: string) => boolean;
    grokTrustFn?: GrokTrustFn;
    claudeAdapterMissing?: (root: string, slash: string) => Promise<string | null>;
    /** `--dry-run`: a grok precondition becomes a note, so the command line still prints. */
    dryRun?: boolean;
  } = {},
): Promise<HarnessLaunch> {
  const notes: string[] = [];
  let bin: string;
  let argv: string[];
  let installHint: string;
  if (harness === "pi") {
    const prepared = await resolvePiLaunchPrompt({
      root,
      slash: target.slash,
      run: deps.piRun,
      sourceExists: deps.sourceExists,
    });
    if (!prepared.ok) return prepared;
    if (prepared.warning) notes.push(prepared.warning);
    bin = "pi";
    argv = buildPiLaunchArgv(target.label, prepared.prompt);
    installHint = "Install pi (https://pi.dev), then retry.";
  } else if (harness === "grok") {
    const problem = await grokLaunchError({
      root,
      slash: target.slash,
      trustFn: deps.grokTrustFn,
      adapterMissing: deps.claudeAdapterMissing,
    });
    if (problem && !deps.dryRun) return { ok: false, message: problem };
    if (problem) notes.push(`grok: ${problem}`);
    bin = "grok";
    argv = buildGrokLaunchArgv(target.slash);
    installHint = "Install Grok Build (the `grok` CLI), then retry.";
  } else {
    const prepared = pointerLaunchPrompt({
      root,
      slash: target.slash,
      host: "the Codex CLI",
      sourceExists: deps.sourceExists,
    });
    if (!prepared.ok) return prepared;
    bin = "codex";
    argv = buildCodexLaunchArgv(prepared.prompt);
    installHint = "Install the Codex CLI, then retry.";
  }
  const missing = missingCapabilitiesLine(harness);
  if (missing) notes.push(missing);
  return { ok: true, bin, argv, notes, installHint };
}

async function launchHarness(
  harness: Exclude<LaunchHarness, "claude">,
  target: LaunchTarget,
  root: string,
  dryRun: boolean,
): Promise<void> {
  const prepared = await prepareHarnessLaunch(harness, target, root, { dryRun });
  if (!prepared.ok) {
    logger.error(prepared.message);
    process.exitCode = 1;
    return;
  }
  for (const line of prepared.notes) note(line);
  if (dryRun) {
    process.stdout.write(`${[prepared.bin, ...prepared.argv].map(shellQuoteArg).join(" ")}\n`);
    return;
  }
  const bin = await whichBinary(prepared.bin);
  if (!bin) {
    logger.error(`${prepared.bin} is not on PATH. ${prepared.installHint}`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = await runInteractive(bin, prepared.argv, root);
}
