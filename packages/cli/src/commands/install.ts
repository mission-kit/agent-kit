import { access } from "node:fs/promises";
import path from "node:path";
import { confirm, isCancel } from "@clack/prompts";
import { defineCommand } from "citty";
import { bold, cyan, green, options as koloristOptions } from "kolorist";
import {
  describeKitStatusLineResult,
  type WriteKitStatusLineResult,
  writeKitStatusLine,
} from "../generator/claude-statusline-setting.js";
import { applyPersonalization, readRepositoryProfile } from "../generator/personalization.js";
import { assessClaudeCommandAdapters } from "../harness/claude-report.js";
import { harnessesById, harnessFlags } from "../harness/registry.js";
import { logHarnessNotices, selectHarnesses } from "../harness/selection.js";
import type { HarnessId } from "../harness/types.js";
import { feedInstallsRegistry } from "../installs/index.js";
import { type ApplyStats, buildManifest, mergeStats, saveManifest } from "../lifecycle/apply.js";
import { warnIfRunningCliBehindNpm } from "../lifecycle/check-updates.js";
import {
  buildHookCliCheck,
  formatHooksOffBlock,
  hookCliResolvable,
} from "../lifecycle/hook-cli.js";
import {
  buildInstallPreview,
  formatInstallPreview,
  type InstallPreview,
} from "../lifecycle/install-preview.js";
import { NextLayoutError, refuseNextLayout, usesNextLayout } from "../lifecycle/next-layout.js";
import { filesFromBefore, formatKeptFiles } from "../lifecycle/own-files.js";
import {
  npxPinned,
  pathBinName,
  pathCliStatus,
  syncPathCliToRuntime,
} from "../lifecycle/path-cli.js";
import { isProtectedPath, resolveProtectedGlobs } from "../lifecycle/protected.js";
import {
  formatPersonalizationSkippedSymlinks,
  logApplyStats,
  SkippedSymlinkError,
} from "../lifecycle/report.js";
import { REGISTRY_CLI_ARGS, resolveRegistryFromCli } from "../lifecycle/resolve-cli.js";
import {
  detectStaleCli,
  formatRerunFlags,
  formatStaleCliRefusal,
  StaleCliError,
} from "../lifecycle/stale-cli.js";
import { installL0, syncFromManifest } from "../lifecycle/sync.js";
import { managedPairs } from "../lifecycle/targets.js";
import { cachedCliNpmLatest } from "../lifecycle/update-notice.js";
import { KIT_VERSION, pinnedCliSpec } from "../lifecycle/version.js";
import { DOMAIN_PACK_IDS, loadAgentKitManifest } from "../manifest/index.js";
import { MANIFEST_RELATIVE_PATH } from "../manifest/types.js";
import { assessEnvironment, type EnvironmentReport } from "../readiness/env-checks.js";
import { canonicalizePackIds, loadRegistry } from "../registry/client.js";
import {
  formatPackIdRewrite,
  legacyPackIdTarget,
  UnknownPackError,
} from "../registry/pack-aliases.js";
import { detectIde } from "../scanner/detect-ide.js";
import { createReadinessReport } from "../scanner/readiness.js";
import { executeSafeReadinessFixes, linkedIgnoreNote } from "../scanner/safe-fixes.js";
import { runScanner } from "../scanner/scan.js";
import { writeReadinessSnapshot } from "../scanner/snapshot.js";
import type { ReadinessReport, SafeReadinessChange } from "../types.js";
import { KIT_PATHS } from "../utils/kit-paths.js";
import { logger } from "../utils/logger.js";
import {
  classifyInstallError,
  confirmProjectRoot,
  isNonInteractive,
  RootRefusedError,
} from "../utils/terminal.js";
import { shouldUseWelcomeColor, withCliProgress } from "../welcome/visual-kit.js";
import { NON_INTERACTIVE_ROOT_ARGS } from "./shared-args.js";

function parsePackList(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  return [
    ...new Set(
      raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

interface InstallOptions {
  cwd: string;
  profile?: string;
  pack?: string;
  registry?: string;
  url?: string;
  ref?: string;
  refresh?: boolean;
  /** Harnesses to write (default none). The command resolves them with `selectHarnesses`. */
  harnesses?: readonly HarnessId[];
  /** Manifest `harnesses` after this install; absent keeps what the manifest has. */
  recordHarnesses?: readonly string[];
  /**
   * `--claude-statusline`: write the kit `statusLine` into project
   * `.claude/settings.json` (skipped when any settings level already sets one).
   * Never implied by `harnesses` or detection.
   */
  claudeStatusline?: boolean;
  /** User settings path for the statusLine skip check (tests; default `~/.claude/settings.json`). */
  userClaudeSettingsPath?: string;
  /** Apply even when the registry is newer than this CLI (manifest stays capped at KIT_VERSION). */
  allowStaleCli?: boolean;
  /** True when the hooks find a CLI to run (`buildHookCliCheck`). */
  hookCliCheck?: () => Promise<boolean>;
  /**
   * Called with what the install is about to write, before the first write.
   * Returning false stops with InstallDeclinedError and nothing written.
   * Absent: no preview (programmatic callers keep today's behavior).
   */
  confirmWrites?: (preview: InstallPreview) => Promise<boolean>;
}

/** The operator declined the preview (or --dry-run): nothing was written. */
export class InstallDeclinedError extends Error {
  constructor(readonly dryRun: boolean) {
    super(dryRun ? "Dry run: nothing written." : "Install cancelled: nothing written.");
    this.name = "InstallDeclinedError";
  }
}

export interface InstallResult {
  projectRoot: string;
  manifestPath: string;
  stats: ApplyStats;
  readiness: ReadinessReport;
  safeChanges: SafeReadinessChange[];
  /** Set only when the Claude Code set was written and .claude/settings.json could not be merged (see personalization.ts). */
  claudeSessionStartInstructions?: string;
  /** Merge allow rows in .claude/settings.json while no CLI resolves for the guard hook. */
  mergeAllowWithoutCli?: string[];
  /**
   * Set only for an install without the Claude Code set where `.claude/` exists (kit-load always
   * emits `.claude/commands/agent-kit.md`) but kit command adapters are missing: one
   * advisory line pointing at `agent-kit update --claude`. Never written to disk.
   */
  claudeAdapterHint?: string;
  /** Set only with `claudeStatusline`: what the statusLine write did. */
  claudeStatusline?: WriteKitStatusLineResult;
}

export interface NextStepOptions {
  /**
   * The kit slash commands are registered in Claude Code: this install wrote them,
   * or `.claude/commands/<first command>.md` already present.
   */
  claude?: boolean;
  /** This install wrote the Qwen Code commands. */
  qwen?: boolean;
  /** Grok Build (formerly Cursor) signals were detected (`scan.ide.ide === "cursor"`). */
  cursor?: boolean;
  /** The Claude Code files were written only for this tool, which reads them. */
  reader?: string;
}

/** First slash command after install: onboarding while readiness has pending actions. */
export function firstCommandAfterInstall(pendingActions: number): string {
  return pendingActions > 0 ? "/agent-kit-onboard" : "/start-project";
}

/**
 * Where the first command runs. The Grok Build desktop app (formerly Cursor) always
 * has the commands (`.cursor/commands/`); Claude Code and Qwen Code only once their
 * adapters exist, so they are named only then. Public name per ADR 2026-12-05 point 5.
 */
export function nextStepSurface(options: NextStepOptions = {}): string {
  const surfaces: string[] = [];
  if (options.reader) surfaces.push(options.reader);
  else {
    if (options.cursor || !(options.claude || options.qwen)) {
      surfaces.push("the Grok Build desktop app");
    }
    if (options.claude) surfaces.push("Claude Code");
  }
  if (options.qwen) surfaces.push("Qwen Code");
  const last = surfaces.pop() as string;
  return surfaces.length > 0 ? `${surfaces.join(", ")} or ${last}` : last;
}

export function nextStepAfterInstall(
  pendingActions: number,
  options: NextStepOptions = {},
): string {
  const command = firstCommandAfterInstall(pendingActions);
  const purpose =
    pendingActions > 0 ? "to resolve the first pending action" : "when you have a deliverable";
  if (!options.claude && !options.cursor && !options.qwen) {
    // No agent detected: name where the command exists now and how Claude Code gets it,
    // never one app as if it had been detected (public issue #172).
    return `Next: run ${command} in your coding agent ${purpose}. The Grok Build desktop app has it now; Claude Code gets it after \`update --claude\`.`;
  }
  return `Next: run ${command} in ${nextStepSurface(options)} ${purpose}.`;
}

/**
 * Surface options for the next-step line: the Claude Code set was written, or the
 * adapter for the first command is already on disk; Cursor from the scan.
 */
export async function resolveNextStepOptions(
  result: Pick<InstallResult, "projectRoot" | "readiness">,
  claudeAdapters: boolean | undefined,
  existsImpl: (p: string) => Promise<boolean> = defaultFileExists,
): Promise<NextStepOptions> {
  const command = firstCommandAfterInstall(result.readiness.pendingActions.length).slice(1);
  const adapter = path.join(result.projectRoot, ".claude", "commands", `${command}.md`);
  const claude = Boolean(claudeAdapters) || (await existsImpl(adapter).catch(() => false));
  return { claude, cursor: result.readiness.scan?.ide?.ide === "cursor" };
}

function printReadinessNarrative(result: InstallResult, options: NextStepOptions): void {
  const { summary, pendingActions } = result.readiness;
  const fixed = result.safeChanges.filter((change) => change.status === "applied").length;
  console.log("\nRepository readiness");
  console.log(
    `  ready: ${summary.ready}, choices: ${summary.needs_choice}, manual: ${summary.manual}, blocked: ${summary.blocked}`,
  );
  console.log(`  safe fixes applied: ${fixed}`);
  console.log(`  pending actions: ${pendingActions.length}`);
  console.log(nextStepAfterInstall(pendingActions.length, options));
}

export interface InstallEpilogueOptions {
  /** Force color on/off; when omitted, derive from shouldUseWelcomeColor(). */
  color?: boolean;
  /** Injectable sink for tests; defaults to console.log. */
  print?: (line: string) => void;
  runtimeVersion?: string;
}

/**
 * Apply a kolorist paint fn, forcing both `enabled` and `supportLevel` for the
 * call. kolorist auto-detects `supportLevel` from stdout/TERM at import time
 * and stays at "none" for non-TTY stdout (piped output, most test runners) -
 * forcing only `enabled` (as elsewhere) still no-ops there. Once our own
 * color gate (`shouldUseWelcomeColor`) has said yes, painting should not be
 * silently dropped by a second, independent detector.
 */
function paint(fn: (s: string | number) => string, text: string): string {
  const prevEnabled = koloristOptions.enabled;
  const prevSupportLevel = koloristOptions.supportLevel;
  koloristOptions.enabled = true;
  koloristOptions.supportLevel = 3;
  try {
    return fn(text);
  } finally {
    koloristOptions.enabled = prevEnabled;
    koloristOptions.supportLevel = prevSupportLevel;
  }
}

/**
 * The post-install "what now" epilogue for the CLI invocation form.
 *
 * `npx` is ephemeral. A PATH hit is not enough: a stale global or pnpm shim
 * will re-stamp the old overlay if the operator follows "run agent-kit directly".
 * Only a PATH binary at this CLI's version is safe to recommend.
 */
export function printInstallEpilogue(
  env: EnvironmentReport,
  options: InstallEpilogueOptions = {},
): void {
  const print = options.print ?? ((line: string) => console.log(line));
  const color = options.color ?? shouldUseWelcomeColor();
  const runtimeVersion = options.runtimeVersion ?? KIT_VERSION;
  const status = pathCliStatus(env, runtimeVersion);

  if (status === "current") {
    const bin = pathBinName(env);
    const line = `PATH \`${bin}\` is v${env.binVersion ?? runtimeVersion}. Run it directly, e.g. \`${bin} doctor\`.`;
    print(color ? paint(green, line) : line);
    return;
  }

  if (status === "behind" || status === "unknown") {
    const line = `Keep using ${npxPinned(runtimeVersion, "<subcommand>")} until PATH is v${runtimeVersion}.`;
    print(color ? paint(green, line) : line);
    return;
  }

  const divider = "─".repeat(60);
  const body = [
    "You ran this through npx, so a bare `agent-kit` isn't on PATH yet.",
    'If you try `agent-kit <subcommand>` next, you will see "command not',
    'found". Pick one:',
    "",
    "  1. Keep using npx (commands work; the hooks need option 2 or 3)",
    `     ${npxPinned(runtimeVersion, "<subcommand>")}`,
    "",
    "  2. Put a bare `agent-kit` on PATH",
    `     ${npxPinned(runtimeVersion, "setup-global")}`,
    "     (fixes a root-owned npm prefix if that's the blocker, or just installs)",
    "",
    "  3. Manual steps",
    "     See docs/getting-started.md (Troubleshooting npm failures), or:",
    "       mkdir -p ~/.npm-global",
    '       npm config set prefix "~/.npm-global"',
    '       export PATH="~/.npm-global/bin:$PATH"',
    `       npm i -g ${pinnedCliSpec(runtimeVersion)}`,
  ];

  print(color ? paint(cyan, divider) : divider);
  const heading = "Heads up: a bare `agent-kit` command won't work yet";
  print(color ? paint(bold, paint(cyan, heading)) : heading);
  for (const line of body) print(line);
  print(color ? paint(cyan, divider) : divider);
}

async function defaultFileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export interface HooksCliLineOptions {
  runtimeVersion?: string;
}

/**
 * A boxed block when the installed hooks cannot resolve a CLI (`hookCliResolvable`),
 * else null. With none (an npx-only run) the Claude Code SessionStart and Bash guard
 * hooks, and the Grok Build hooks, fail open and check nothing. Printed last, so the
 * run does not end on output that reads as a working guard (public issue #172).
 */
export async function hooksNeedCliBlock(
  env: EnvironmentReport,
  projectRoot: string,
  options: HooksCliLineOptions & {
    /** Merge allow rows of the user in `.claude/settings.json`. */
    mergeAllowWithoutCli?: readonly string[];
    /** The Qwen Code hooks were installed too. */
    qwen?: boolean;
    processEnv?: NodeJS.ProcessEnv;
  } = {},
): Promise<string[] | null> {
  const resolvable = await hookCliResolvable(projectRoot, {
    binOnPath: env.binOnPath,
    env: options.processEnv,
  });
  if (resolvable) return null;
  return formatHooksOffBlock(options.mergeAllowWithoutCli ?? [], options.runtimeVersion, {
    qwen: options.qwen,
  });
}

async function printPostInstallSummary(
  result: InstallResult,
  options: NextStepOptions,
): Promise<void> {
  printReadinessNarrative(result, options);
  if (result.claudeAdapterHint) logger.info(result.claudeAdapterHint);
  const env = await assessEnvironment();
  const sync = await syncPathCliToRuntime({ runtimeVersion: KIT_VERSION, env });
  for (const line of sync.lines) console.log(line);
  printInstallEpilogue(sync.env, { runtimeVersion: KIT_VERSION });
  const hooksBlock = await hooksNeedCliBlock(sync.env, result.projectRoot, {
    mergeAllowWithoutCli: result.mergeAllowWithoutCli,
    qwen: options.qwen,
  });
  if (hooksBlock) for (const line of hooksBlock) console.warn(line);
}

export async function performInstall(options: InstallOptions): Promise<InstallResult> {
  const projectRoot = path.resolve(options.cwd);
  if (await usesNextLayout(projectRoot)) throw new NextLayoutError();
  const harnesses = harnessesById(options.harnesses ?? []);
  const packs = parsePackList(options.pack);
  const existing = await loadAgentKitManifest(projectRoot, { onWarning: logger.warn });
  const registry = await resolveRegistryFromCli({
    cwd: projectRoot,
    registry: options.registry,
    url: options.url,
    ref: options.ref,
    refresh: options.refresh,
    manifest: existing,
  });
  try {
    // Same guard as update: the manifest below is stamped with KIT_VERSION,
    // so a stale binary would record its own version over newer content.
    // Without it, install was the way around update's refusal.
    const stale = await detectStaleCli(registry.root, { warn: logger.warn });
    if (stale && !options.allowStaleCli) throw new StaleCliError(stale);

    // Legacy pack ids resolve to the id the registry ships and are rewritten
    // in the manifest. An unknown id passed with --pack fails before any
    // write; one already in the manifest is skipped by sync with a warning.
    const packIds = await canonicalizePackIds(
      registry.root,
      packs.length > 0 ? packs : existing?.packs,
    );
    const unknownFlagPack = packs.find((id) => packIds.unknown.includes(id));
    if (unknownFlagPack) throw new UnknownPackError(unknownFlagPack, packIds.knownIds);

    const draft = buildManifest({
      version: KIT_VERSION,
      profile: options.profile ?? existing?.profile ?? "default",
      packs: packIds.packs,
      skills: existing?.skills,
      harnesses: options.recordHarnesses ?? existing?.harnesses,
      protected: existing?.protected,
      personalization: existing?.personalization,
      registryUrl: registry.url ?? existing?.registry?.url,
      registryRef: registry.ref ?? existing?.registry?.ref,
    });
    // Keep fields a newer CLI wrote; saveManifest writes them back verbatim.
    if (existing?.unknownFields) draft.unknownFields = existing.unknownFields;
    if (existing?.overrides?.length) draft.overrides = existing.overrides;
    const own = await filesFromBefore(registry.root, projectRoot, draft, existing);
    draft.protected = [...new Set([...(draft.protected ?? []), ...own])];

    if (options.confirmWrites) {
      const { pairs } = await managedPairs(registry.root, draft);
      const protectedGlobs = resolveProtectedGlobs(draft);
      const preview = await buildInstallPreview({
        projectRoot,
        targets: pairs
          .map((pair) => pair.targetRel)
          .filter((rel) => !isProtectedPath(rel, protectedGlobs)),
        harnesses: await Promise.all(harnesses.map((harness) => harness.plan(projectRoot))),
        claudeStatusline: options.claudeStatusline,
        ide: (await detectIde(projectRoot)).ide,
      });
      if (!(await options.confirmWrites(preview))) throw new InstallDeclinedError(false);
    }

    const stats =
      (draft.packs?.length ?? 0) > 0 || (draft.skills?.length ?? 0) > 0
        ? await syncFromManifest(registry.root, projectRoot, draft)
        : await installL0(registry.root, projectRoot, resolveProtectedGlobs(draft));
    // Symlinked targets outside the project were not written: do not record
    // this version in the manifest as if the install had landed.
    if (stats.skippedSymlink.length > 0) throw new SkippedSymlinkError(stats);
    const manifestPath = await saveManifest(projectRoot, draft);
    if (own.length > 0) logger.warn(formatKeptFiles(own, manifestPath));
    for (const rewrite of packIds.rewrites) logger.info(formatPackIdRewrite(rewrite));
    const readinessExecution = await executeSafeReadinessFixes(projectRoot, {
      generatorVersion: KIT_VERSION,
    });
    const linkedIgnore = linkedIgnoreNote(readinessExecution.changes);
    if (linkedIgnore) logger.warn(linkedIgnore);
    let readiness = readinessExecution.after;
    let claudeSessionStartInstructions: string | undefined;
    let mergeAllowWithoutCli: string[] | undefined;
    const profile = await readRepositoryProfile(projectRoot);
    if (profile) {
      const registryIndex = await loadRegistry(registry.root);
      const personalization = await applyPersonalization({
        rootDir: projectRoot,
        registryRoot: registry.root,
        profile,
        report: readinessExecution.after,
        registry: registryIndex,
        manifest: draft,
        generatorVersion: KIT_VERSION,
        harnesses,
        hookCliCheck: options.hookCliCheck,
      });
      mergeAllowWithoutCli = personalization.mergeAllowWithoutCli;
      // This manifest already leaves out skill/pack ids whose install skipped
      // symlinks and keeps protected entries: save it and the snapshot even
      // when failing on those skips below.
      await saveManifest(projectRoot, personalization.manifest);
      claudeSessionStartInstructions = personalization.result.claudeSessionStartInstructions;
      readiness = createReadinessReport(await runScanner(projectRoot), {
        generatorVersion: KIT_VERSION,
      });
      readiness.appliedSafeFixes = readinessExecution.after.appliedSafeFixes;
      if (personalization.stats.skippedSymlink.length > 0) {
        await writeReadinessSnapshot(projectRoot, readiness);
        throw new SkippedSymlinkError(
          mergeStats(stats, personalization.stats),
          formatPersonalizationSkippedSymlinks(
            personalization.stats.skippedSymlink,
            personalization.notRecorded,
          ),
          claudeSessionStartInstructions,
        );
      }
    }
    await writeReadinessSnapshot(projectRoot, readiness);
    const claudeStatusline = options.claudeStatusline
      ? await writeKitStatusLine(projectRoot, { userSettingsPath: options.userClaudeSettingsPath })
      : undefined;
    const claudeAdapterHint = options.harnesses?.includes("claude")
      ? undefined
      : (await assessClaudeCommandAdapters(projectRoot))[0];

    return {
      projectRoot,
      manifestPath,
      stats,
      readiness,
      safeChanges: readinessExecution.changes,
      ...(claudeSessionStartInstructions ? { claudeSessionStartInstructions } : {}),
      ...(mergeAllowWithoutCli ? { mergeAllowWithoutCli } : {}),
      ...(claudeAdapterHint ? { claudeAdapterHint } : {}),
      ...(claudeStatusline ? { claudeStatusline } : {}),
    };
  } finally {
    await registry.unlock?.();
  }
}

/** Flags a stale-CLI refusal repeats in its re-run line, in this order. */
const INSTALL_RERUN_FLAGS = [
  "pack",
  "claude",
  "qwen",
  "claude-statusline",
  "dry-run",
  "yes",
  "force-root",
  "cwd",
  "registry",
  "url",
  "ref",
  "refresh",
] as const;

function logStatusLineResult(result: WriteKitStatusLineResult): void {
  const { warn, line } = describeKitStatusLineResult(result);
  if (warn) logger.warn(line);
  else logger.success(line);
}

/** TTY confirm after the preview; cancel (Ctrl+C / Esc) reads as no. */
async function confirmInstall(): Promise<boolean> {
  const answer = await confirm({ message: "Write these files?", initialValue: true });
  return !isCancel(answer) && Boolean(answer);
}

export const installCommand = defineCommand({
  meta: {
    name: "install",
    description: `Install the kit in this repository (core commands, rules and skills, plus optional packs) and write ${MANIFEST_RELATIVE_PATH}.`,
  },
  args: {
    profile: {
      type: "positional",
      description: "Install profile name stored in the manifest (default: default)",
      required: false,
    },
    pack: {
      type: "string",
      description: `Comma-separated L1 pack ids (e.g. cybersec,devops). Known: ${DOMAIN_PACK_IDS.join(", ")}`,
    },
    ...NON_INTERACTIVE_ROOT_ARGS,
    "allow-stale-cli": {
      type: "boolean",
      description:
        "Install even when this CLI is older than the registry it is syncing from; the manifest is then stamped with this CLI's version, not the registry's (factory/dev only)",
      default: false,
    },
    claude: {
      type: "boolean",
      description:
        "Write the Claude Code set without detection: .claude/commands/*.md pointer adapters for the installed commands, and the SessionStart and PreToolUse(Bash) hooks plus permission rows in .claude/settings.json. Default: written when Claude Code is detected (claude on PATH, or your own files in .claude/)",
      negativeDescription: "Leave the Claude Code commands and hooks out",
    },
    qwen: {
      type: "boolean",
      description:
        "Write the Qwen Code set without detection: .qwen/commands/*.md pointers for the installed commands, and the session context and shell guard hooks in .qwen/settings.json. Default: written when Qwen Code is detected (qwen on PATH, or your own files in .qwen/)",
      negativeDescription: "Leave the Qwen Code commands and hooks out",
    },
    "claude-statusline": {
      type: "boolean",
      description:
        "Write the kit statusLine (`agent-kit statusline`) into .claude/settings.json. Opt-in only, never on detection or --claude; skipped when project, local or user settings already set statusLine",
      default: false,
    },
    "dry-run": {
      type: "boolean",
      description: "Print what install would write (by area, plus root files) and write nothing",
      default: false,
    },
    verbose: {
      type: "boolean",
      description: "List every written file instead of a count by area",
      default: false,
    },
    cwd: {
      type: "string",
      default: process.cwd(),
    },
    ...REGISTRY_CLI_ARGS,
  },
  async run({ args }) {
    if (await refuseNextLayout(args.cwd)) return;
    const nonInteractive = args.yes || isNonInteractive();
    if (nonInteractive) {
      logger.info("Non-interactive mode: skipping prompts, using defaults.");
    }

    let projectRoot: string;
    try {
      projectRoot = await confirmProjectRoot(args.cwd, {
        nonInteractive,
        command: "install",
        forceRoot: args["force-root"],
      });
    } catch (err) {
      if (err instanceof RootRefusedError) {
        logger.error(err.message);
        if (err.recovery) console.error(`\n${err.recovery}\n`);
        process.exitCode = 1;
        return;
      }
      throw err;
    }
    logger.info(`Installing into: ${projectRoot}`);
    logger.info(`CLI v${KIT_VERSION}`);
    // npm latest comes from the machine notice cache (one lookup a day); no
    // config.json stamp, so a consumer repo gains no new file.
    await warnIfRunningCliBehindNpm(projectRoot, {
      warn: (message) => logger.warn(message),
      stamp: false,
      fetchLatest: async () => (await cachedCliNpmLatest())?.version ?? null,
    });

    const packs = parsePackList(args.pack);
    for (const id of packs) {
      if (
        !DOMAIN_PACK_IDS.includes(id as (typeof DOMAIN_PACK_IDS)[number]) &&
        !legacyPackIdTarget(id)
      ) {
        logger.warn(`Pack '${id}' is not in the known L1 list; will still try registry.`);
      }
    }

    try {
      // A spinner would repaint over the preview prompt: only --yes / non-TTY runs get it.
      const showsPreview = Boolean(args["dry-run"]) || !nonInteractive;
      const installed = await loadAgentKitManifest(projectRoot, { onWarning: () => {} });
      const selection = await selectHarnesses(projectRoot, {
        command: "install",
        flags: harnessFlags(args),
        recorded: installed?.harnesses,
        detect: { protectedGlobs: resolveProtectedGlobs(installed) },
      });
      logHarnessNotices(selection.notices);
      const selected = selection.decisions.filter((d) => d.selected);
      const harnesses = selected.map((d) => d.harness.id);
      const runInstall = () =>
        performInstall({
          cwd: projectRoot,
          profile: args.profile as string | undefined,
          pack: args.pack,
          registry: args.registry,
          url: args.url,
          ref: args.ref,
          refresh: args.refresh,
          harnesses,
          recordHarnesses: selection.record,
          hookCliCheck: buildHookCliCheck(projectRoot),
          claudeStatusline: args["claude-statusline"],
          allowStaleCli: args["allow-stale-cli"],
          confirmWrites: async (preview) => {
            const dryRun = Boolean(args["dry-run"]);
            if (!dryRun && nonInteractive) return true;
            for (const line of formatInstallPreview(preview)) console.log(line);
            if (dryRun) throw new InstallDeclinedError(true);
            return confirmInstall();
          },
        });
      const result = showsPreview
        ? await runInstall()
        : await withCliProgress("install", runInstall);
      logApplyStats(result.stats, { summary: !args.verbose });
      logger.success(`Manifest written: ${result.manifestPath}`);
      logger.success(`Readiness snapshot written: ${KIT_PATHS.local.readiness}`);
      // --no-claude is an answer already: no advisory asking to add the adapters.
      if (args.claude === false) result.claudeAdapterHint = undefined;
      const nextStep = await resolveNextStepOptions(result, harnesses.includes("claude"));
      const reader = selected.find((d) => d.reader)?.reader;
      await printPostInstallSummary(result, {
        ...nextStep,
        qwen: harnesses.includes("qwen"),
        ...(reader ? { reader } : {}),
      });
      if (result.claudeSessionStartInstructions) {
        logger.warn("Could not merge the Claude Code SessionStart hook automatically:");
        console.log(`\n${result.claudeSessionStartInstructions}\n`);
      }
      if (result.claudeStatusline) logStatusLineResult(result.claudeStatusline);
      await feedInstallsRegistry(result.projectRoot);
    } catch (err) {
      if (err instanceof InstallDeclinedError) {
        logger.info(err.message);
        return;
      }
      if (err instanceof StaleCliError) {
        const profile = typeof args.profile === "string" && args.profile ? `${args.profile} ` : "";
        const refusal = formatStaleCliRefusal({
          command: "install",
          stale: err.stale,
          rerun: `${profile}${formatRerunFlags(args, INSTALL_RERUN_FLAGS)}`.trim(),
        });
        logger.error(refusal.error);
        console.error(refusal.recovery);
        process.exitCode = 1;
        return;
      }
      if (err instanceof UnknownPackError) {
        logger.error(err.message);
        process.exitCode = 1;
        return;
      }
      if (err instanceof SkippedSymlinkError) {
        logApplyStats(err.stats);
        logger.error(err.message);
        if (err.claudeSessionStartInstructions) {
          logger.warn("Could not merge the Claude Code SessionStart hook automatically:");
          console.log(`\n${err.claudeSessionStartInstructions}\n`);
        }
        process.exitCode = 1;
        return;
      }
      const hint = classifyInstallError(err);
      logger.error(hint.message);
      console.error(`\n${hint.recovery}\n`);
      // exitCode + return (not process.exit): an immediate exit can truncate
      // the recovery hint when stderr is a pipe (CI/log capture), and it
      // matches the refusal path above and update.ts.
      process.exitCode = 1;
      return;
    }
  },
});
