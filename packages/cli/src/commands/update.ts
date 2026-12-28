import { isDeepStrictEqual } from "node:util";
import { confirm } from "@clack/prompts";
import { defineCommand } from "citty";
import { CLAUDE_MD_REL, migrateClaudeMdCommitSection } from "../generator/claude-kit-load.js";
import {
  describeKitStatusLineResult,
  planKitStatusLineDrift,
  writeKitStatusLine,
} from "../generator/claude-statusline-setting.js";
import { type HarnessFlags, harnessFlags } from "../harness/registry.js";
import { logHarnessNotices, selectHarnesses } from "../harness/selection.js";
import { feedInstallsRegistry } from "../installs/index.js";
import { type ApplyStats, buildManifest, saveManifest } from "../lifecycle/apply.js";
import { checkForUpdates } from "../lifecycle/check-updates.js";
import { buildHookCliCheck } from "../lifecycle/hook-cli.js";
import { NEXT_LAYOUT_MESSAGE, refuseNextLayout, usesNextLayout } from "../lifecycle/next-layout.js";
import { seedManagedHashLedger } from "../lifecycle/overlay.js";
import { syncPathCliToRuntime } from "../lifecycle/path-cli.js";
import { isProtectedPath, resolveProtectedGlobs } from "../lifecycle/protected.js";
import { formatSkippedSymlinks, logApplyStats } from "../lifecycle/report.js";
import {
  blockingPinnedRef,
  PinnedRefError,
  REGISTRY_CLI_ARGS,
  resolveRegistryFromCli,
  versionToRecord,
} from "../lifecycle/resolve-cli.js";
import { dropRetiredSkillIds, formatRetiredSkillDrop } from "../lifecycle/retired.js";
import { detectStaleCli, formatRerunFlags, formatStaleCliRefusal } from "../lifecycle/stale-cli.js";
import { syncFromManifest } from "../lifecycle/sync.js";
import { managedPairs } from "../lifecycle/targets.js";
import { KIT_VERSION } from "../lifecycle/version.js";
import { loadAgentKitManifest } from "../manifest/index.js";
import { MANIFEST_RELATIVE_PATH } from "../manifest/types.js";
import { NEW_ROOT, OLD_ROOT } from "../migrate/mapping.js";
import { MigrationError } from "../migrate/migrate.js";
import { layoutState, migrateBeforeUpdate, undoMove } from "../migrate/update-step.js";
import { formatQueueLeaseRefusal, inspectQueueLease } from "../plan-loop/queue-lease.js";
import { canonicalizePackIds } from "../registry/client.js";
import { formatPackIdRewrite } from "../registry/pack-aliases.js";
import { applyKitOwnedIgnores, GITIGNORE_REL } from "../scanner/safe-fixes.js";
import { KIT_DIR, KIT_PATHS } from "../utils/kit-paths.js";
import { logger } from "../utils/logger.js";
import { confirmProjectRoot, isNonInteractive, RootRefusedError } from "../utils/terminal.js";
import { withCliProgress } from "../welcome/visual-kit.js";
import { NON_INTERACTIVE_ROOT_ARGS } from "./shared-args.js";

/** Flags a stale-CLI refusal repeats in its re-run line, in this order. */
const UPDATE_RERUN_FLAGS = [
  "claude",
  "qwen",
  "codex",
  "claude-statusline",
  "remove-claude-commit-section",
  "yes",
  "force-root",
  "force",
  "seed-overlay",
  "cwd",
  "registry",
  "url",
  "ref",
  "refresh",
] as const;

/** Only a CLI of the 7 layout moves files, so only that one offers the way back. */
const UNDO_MOVE_ARG: Record<string, { type: "boolean"; description: string; default: boolean }> =
  KIT_DIR === NEW_ROOT
    ? {
        "undo-move": {
          type: "boolean",
          description: `Put this repository back on the 6.x layout (${OLD_ROOT}/), with the plans, memory and HANDOFF as they are now`,
          default: false,
        },
      }
    : {};

export const updateCommand = defineCommand({
  meta: {
    name: "update",
    description:
      "Re-apply the kit's core files, packs and skills from the registry (never overwrites files you protected). --check = notify-only.",
  },
  args: {
    cwd: {
      type: "string",
      default: process.cwd(),
    },
    check: {
      type: "boolean",
      description:
        "Check-only: compare installed version to the resolved registry (public tags, or --registry local checkout); never apply L0 writes",
      default: false,
    },
    json: {
      type: "boolean",
      description: "Print machine-readable JSON (with --check)",
      default: false,
    },
    "respect-prefs": {
      type: "boolean",
      description: `Honor updateCheck.enabled and intervalDays from ${KIT_PATHS.contract.config} (hooks)`,
      default: false,
    },
    stamp: {
      type: "boolean",
      description: "Persist updateCheck.lastCheckedAt after a network check",
      default: false,
    },
    "seed-overlay": {
      type: "boolean",
      description:
        "Seed the managed-hash ledger from current local overlay files before applying (factory/dogfood only; consumers should not use this)",
      default: false,
    },
    "allow-stale-cli": {
      type: "boolean",
      description:
        "Apply even when this CLI is older than the registry it is syncing from; the manifest is then stamped with this CLI's version, not the registry's (factory/dev only)",
      default: false,
    },
    force: {
      type: "boolean",
      description: `Apply even while another live writer holds the queue lease (${KIT_PATHS.local.queueLock}); an operator choice, never a default`,
      default: false,
    },
    ...UNDO_MOVE_ARG,
    claude: {
      type: "boolean",
      description: `Write the Claude Code set (the ledger-aware .claude/settings.json merge and the .claude/commands/* pointer adapters) and list claude in ${MANIFEST_RELATIVE_PATH}. Default: the harnesses that list names`,
      negativeDescription:
        "Take claude out of that list; its files stay, and update only prints what .claude/settings.json is missing",
    },
    qwen: {
      type: "boolean",
      description: `Write the Qwen Code set (the hooks in .qwen/settings.json and the .qwen/commands/* pointers) and list qwen in ${MANIFEST_RELATIVE_PATH}. Default: the harnesses that list names`,
      negativeDescription: "Take qwen out of that list; its files stay",
    },
    codex: {
      type: "boolean",
      description: `Write the Codex set (the hooks in .codex/hooks.json and the .agents/skills/* pointers) and list codex in ${MANIFEST_RELATIVE_PATH}. Default: the harnesses that list names`,
      negativeDescription: "Take codex out of that list; its files stay",
    },
    "claude-statusline": {
      type: "boolean",
      description:
        "Write or refresh the kit statusLine (`agent-kit statusline`) in .claude/settings.json. Opt-in only, never on detection or --claude; skipped when project, local or user settings already set statusLine. Without it update only reports a drifted kit statusLine",
      default: false,
    },
    "remove-claude-commit-section": {
      type: "boolean",
      description:
        'Remove the "Commit messages" section an earlier kit version wrote into CLAUDE.md, when its text is unchanged. Without this flag update never removes it',
      default: false,
    },
    all: {
      type: "boolean",
      description:
        "Operator-typed only: update every repo in the machine install registry, one branch chore/kit-X.Y.Z and one PR/MR per repo after one plan table and one confirm; refuses without a TTY or inside an agent session; never merges",
      default: false,
    },
    "include-worktrees": {
      type: "boolean",
      description: "With --all: also update linked git worktrees (excluded by default)",
      default: false,
    },
    ...NON_INTERACTIVE_ROOT_ARGS,
    ...REGISTRY_CLI_ARGS,
  },
  async run({ args }) {
    if (args.all) {
      if (args.check) {
        logger.error(
          "--all and --check do not combine; use agent-kit installs list to see versions.",
        );
        process.exitCode = 1;
        return;
      }
      // Lazy: update-all imports applyUpdateAtRoot from this module.
      const { runUpdateAll } = await import("./update-all.js");
      const result = await runUpdateAll({
        includeWorktrees: args["include-worktrees"],
        applyOptions: {
          registry: args.registry,
          url: args.url,
          ref: args.ref,
          refresh: args.refresh,
          ...harnessFlags(args),
          removeClaudeCommitSection: args["remove-claude-commit-section"],
        },
      });
      const failed = result.results.some((r) => r.outcome.status === "error");
      if (result.status === "refused" || result.status === "preflight-stop" || failed) {
        process.exitCode = 1;
      }
      return;
    }
    if (args.check) {
      const result = await checkForUpdates(args.cwd, {
        respectPrefs: Boolean(args["respect-prefs"]),
        stamp: Boolean(args.stamp),
        publicRegistryUrl: typeof args.url === "string" && args.url ? args.url : undefined,
        registryPath:
          typeof args.registry === "string" && args.registry ? args.registry : undefined,
      });

      if (args.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        const line = `[${result.status}] ${result.message}`;
        if (result.status === "error") logger.error(line);
        else if (result.status === "update-available") logger.warn(line);
        else if (result.status.startsWith("skipped-")) logger.warn(line);
        else logger.info(line);
      }

      // Exit 0 always for successful check semantics; status is in payload.
      // Non-zero only on hard check errors so hooks can distinguish fetch failures.
      if (result.status === "error") process.exitCode = 2;
      return;
    }

    if (await refuseNextLayout(args.cwd)) return;
    const nonInteractive = args.yes || isNonInteractive();
    let projectRoot: string;
    try {
      projectRoot = await confirmProjectRoot(args.cwd, {
        nonInteractive,
        command: "update",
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

    if (KIT_DIR === NEW_ROOT && (args as Record<string, unknown>)["undo-move"] === true) {
      if (!(await undoMove(projectRoot))) process.exitCode = 1;
      return;
    }

    const result = await applyUpdateAtRoot(projectRoot, {
      registry: args.registry,
      url: args.url,
      ref: args.ref,
      refresh: args.refresh,
      force: args.force,
      allowStaleCli: args["allow-stale-cli"],
      seedOverlay: args["seed-overlay"],
      ...harnessFlags(args),
      claudeStatusline: args["claude-statusline"],
      removeClaudeCommitSection: args["remove-claude-commit-section"],
      rerun: formatRerunFlags(args, UPDATE_RERUN_FLAGS),
      syncPathCli: nonInteractive ? "print" : "ask",
      confirmMigration: nonInteractive
        ? undefined
        : async () => (await confirm({ message: "Move these files?" })) === true,
    });
    if (result.status === "refused" || result.status === "failed") process.exitCode = 1;
  },
});

/** Harness flags by id: true / false for `--<id>` / `--no-<id>`; unset: the manifest list. */
export interface ApplyUpdateOptions extends HarnessFlags {
  registry?: string;
  url?: string;
  ref?: string;
  refresh?: boolean;
  /** Apply even while another live writer holds the queue lease (operator choice). */
  force?: boolean;
  allowStaleCli?: boolean;
  seedOverlay?: boolean;
  /** `--claude-statusline`: write or refresh the kit statusLine (never implied by `claude`). */
  claudeStatusline?: boolean;
  /** User settings path for the statusLine skip check (tests; default `~/.claude/settings.json`). */
  userClaudeSettingsPath?: string;
  /** Remove the shipped "Commit messages" section from CLAUDE.md (operator flag only). */
  removeClaudeCommitSection?: boolean;
  /** Flags repeated in a stale-CLI refusal's re-run line. */
  rerun?: string;
  /**
   * Do not rewrite a manifest only to add `harnesses` to it (`update --all`: an otherwise
   * current repository gets no branch for the field). A harness flag records it anyway.
   */
  skipFieldOnlyManifest?: boolean;
  /** Asked before the move to the 7 layout; absent: the preview is printed and the move runs. */
  confirmMigration?: () => Promise<boolean>;
  /** Sync the PATH CLI to this runtime after the apply (single-repo update only). */
  syncPathCli?: "ask" | "print";
}

export type ApplyUpdateResult =
  | {
      status: "applied";
      fromVersion: string;
      toVersion: string;
      stats: ApplyStats;
      /** Files of the selected harnesses, and `CLAUDE.md`, this run changed (not part of `stats`). */
      claudeWritten: string[];
      /** Lines this run added to `.gitignore` (not part of `stats`). */
      ignoreLines: string[];
    }
  | { status: "no-manifest" }
  /** Mission Kit 7 layout, lease held or stale CLI: nothing was written. */
  | { status: "refused"; reason: string }
  /** Partial apply (symlink outside the project): the manifest was not stamped. */
  | { status: "failed"; reason: string };

/**
 * The update apply for one confirmed absolute project root. Logs the same
 * lines as `agent-kit update` and returns the outcome instead of setting
 * `process.exitCode`, so `update --all` can run it per repository. It never
 * prompts and never confirms the root: callers do that first.
 */
export async function applyUpdateAtRoot(
  projectRoot: string,
  options: ApplyUpdateOptions = {},
): Promise<ApplyUpdateResult> {
  if (await usesNextLayout(projectRoot)) {
    logger.error(NEXT_LAYOUT_MESSAGE);
    return { status: "refused", reason: NEXT_LAYOUT_MESSAGE };
  }
  const layout = await layoutState(projectRoot);
  if (layout.kind === "both") {
    const reason = `This repository has a kit manifest in ${OLD_ROOT}/ and in ${NEW_ROOT}/. Keep the folder with your current HANDOFF and plans, move the other one away, and run update again.`;
    logger.error(reason);
    return { status: "refused", reason };
  }
  let existing = await loadAgentKitManifest(projectRoot, {
    onWarning: logger.warn,
    ...(layout.kind === "pending" ? { rel: layout.manifestRel } : {}),
  });
  if (!existing) {
    logger.warn(`No ${MANIFEST_RELATIVE_PATH} — run agent-kit install first.`);
    return { status: "no-manifest" };
  }

  // Live-writer check (ADR 2026-07-26 Amend 2026-11-16): another session
  // holding the queue lease may be reading or writing L0 right now. Same
  // verdict as `agent-kit queue lease`; free, stale and own session proceed.
  const lease = inspectQueueLease(projectRoot);
  if (lease.kind === "held" && !options.force) {
    const reason = formatQueueLeaseRefusal(lease, {
      what: "another live session writes this workspace, so update will not rewrite L0",
      next: "run agent-kit update again (--force applies anyway; operator choice)",
    });
    logger.error(reason);
    return { status: "refused", reason };
  }

  // An update from an old tag installs old files, so it must not read as an update to this CLI.
  const pinned = await blockingPinnedRef({
    cwd: projectRoot,
    registry: options.registry,
    ref: options.ref,
    manifest: existing,
    version: KIT_VERSION,
  });
  if (pinned) {
    const reason = new PinnedRefError(pinned, "update").message;
    logger.error(reason);
    return { status: "refused", reason };
  }

  const registry = await resolveRegistryFromCli({
    cwd: projectRoot,
    registry: options.registry,
    url: options.url,
    ref: options.ref,
    refresh: options.refresh,
    manifest: existing,
  });
  try {
    logger.info(`Registry: ${registry.root} (${registry.source})`);

    // The manifest version below is this binary's KIT_VERSION, so an apply
    // can never deliver a version newer than the CLI running it. Refuse
    // rather than write a capped manifest and report success -- that is the
    // shape that makes an operator re-run `update` expecting a bump. The
    // guard is deliberately not lifted by --yes: non-interactive and hook
    // paths are exactly where a silent capped write does the most damage.
    const stale = await detectStaleCli(registry.root, { warn: logger.warn });
    if (stale && !options.allowStaleCli) {
      const refusal = formatStaleCliRefusal({
        command: "update",
        stale,
        rerun: options.rerun ?? "",
      });
      logger.error(refusal.error);
      console.error(refusal.recovery);
      return { status: "refused", reason: refusal.error };
    }

    const version = await versionToRecord(registry, options);

    if (layout.kind === "pending") {
      const { pairs } = await managedPairs(registry.root, existing);
      const kitTargets = pairs.map((pair) => pair.targetRel);
      const kept = resolveProtectedGlobs(existing);
      const migrated = await migrateBeforeUpdate(projectRoot, layout, {
        kitTargets,
        rewritten: kitTargets.filter((rel) => !isProtectedPath(rel, kept)),
        confirm: options.confirmMigration,
      }).catch((err: unknown) => {
        if (err instanceof MigrationError) return { refused: err.message };
        throw err;
      });
      if (migrated === null) return { status: "refused", reason: "Not moved: you said no." };
      if ("refused" in migrated) {
        logger.error(migrated.refused);
        return { status: "refused", reason: migrated.refused };
      }
      // Its protected paths and overrides now name the new folder.
      existing = (await loadAgentKitManifest(projectRoot)) ?? existing;
    }

    // Legacy pack ids (ADR 2026-07-19_l1-pack-ids-english) are rewritten to
    // the id the registry ships; unknown ids stay and sync warns about them.
    const packIds = await canonicalizePackIds(registry.root, existing.packs);
    // Skills the registry retired (ADR 2026-11-26 third-party skill license policy).
    const retiredSkills = dropRetiredSkillIds(existing.skills);
    const next = buildManifest({
      version,
      profile: existing.profile,
      packs: packIds.packs,
      skills: retiredSkills.skills,
      protected: existing.protected,
      // Restamp generatorVersion with the CLI that ran this apply so the two
      // version fields in the manifest stop disagreeing after an update. The
      // personalization result file itself is not regenerated here.
      personalization: existing.personalization
        ? { ...existing.personalization, generatorVersion: KIT_VERSION }
        : undefined,
      registryUrl: registry.url ?? existing.registry?.url,
      registryRef: registry.ref ?? existing.registry?.ref,
    });
    // Preserve optional metadata from existing manifest
    if (existing.overrides?.length) next.overrides = existing.overrides;
    if (existing.unknownFields) next.unknownFields = existing.unknownFields;
    if (next.version === existing.version && existing.installedAt) {
      next.installedAt = existing.installedAt;
    }

    if (options.seedOverlay) {
      await seedManagedHashLedger(projectRoot);
      logger.info("Seeded managed-hash ledger from current local overlay files.");
    }
    const stats = await withCliProgress("update", () =>
      syncFromManifest(registry.root, projectRoot, next),
    );
    if (stats.skippedSymlink.length > 0) {
      // Some kit content did not land; stamping the new version would claim
      // it did. Keep the manifest as-is and fail loudly.
      logApplyStats(stats);
      const reason = formatSkippedSymlinks(stats.skippedSymlink);
      logger.error(reason);
      return { status: "failed", reason };
    }
    const protectedGlobs = resolveProtectedGlobs(next);
    const flags = harnessFlags({ ...options });
    const selection = await selectHarnesses(projectRoot, {
      command: "update",
      flags,
      recorded: existing.harnesses,
      detect: { protectedGlobs },
    });
    logHarnessNotices(selection.notices);
    const claudeWritten: string[] = [];
    // Printed after everything else, so the run does not end on lines that read as a working guard.
    const closing: string[] = [];
    // manifest.protected is never edited here.
    for (const { harness, selected, reportDrift } of selection.decisions) {
      if (!selected && !reportDrift) continue;
      const refreshed = await harness.refresh({
        rootDir: projectRoot,
        protectedGlobs,
        hookCliCheck: buildHookCliCheck(projectRoot),
        selected,
      });
      if (refreshed.failure) {
        logApplyStats(stats);
        logger.error(refreshed.failure);
        return { status: "failed", reason: refreshed.failure };
      }
      claudeWritten.push(...refreshed.written);
      closing.push(...(refreshed.closing ?? []));
    }
    if (options.claudeStatusline) {
      const line = await writeKitStatusLine(projectRoot, {
        userSettingsPath: options.userClaudeSettingsPath,
      });
      const { warn, line: text } = describeKitStatusLineResult(line);
      if (warn) logger.warn(text);
      else console.log(text);
      const changed = [
        ...(line.status === "applied" || line.status === "refreshed" ? [line.relativePath] : []),
        ...(line.ledgerPath ? [line.ledgerPath] : []),
      ];
      for (const rel of changed) if (!claudeWritten.includes(rel)) claudeWritten.push(rel);
    } else {
      // Report-only: without the flag the kit statusLine is never written.
      const drift = await planKitStatusLineDrift(projectRoot);
      if (drift) console.log(drift);
    }
    // Never removed without the operator's flag; an override on CLAUDE.md means
    // the operator owns every byte of it, so the flag does not reach past it.
    if (options.removeClaudeCommitSection) {
      if (existing.overrides?.some((o) => o.path === CLAUDE_MD_REL)) {
        logger.info(
          `${CLAUDE_MD_REL}: the "Commit messages" section was not removed: the manifest overrides ${CLAUDE_MD_REL}.`,
        );
      } else {
        const commitSection = await migrateClaudeMdCommitSection(projectRoot);
        if (commitSection.message) logger.info(commitSection.message);
        claudeWritten.push(...commitSection.written);
      }
    }
    // Files the kit writes for this machine only: without their lines they read as changes.
    const ignoreLines = isProtectedPath(GITIGNORE_REL, protectedGlobs)
      ? []
      : await applyKitOwnedIgnores(projectRoot);
    const onlyTheField =
      existing.harnesses === undefined &&
      Object.keys(flags).length === 0 &&
      stats.written.length + stats.removed.length + claudeWritten.length + ignoreLines.length ===
        0 &&
      isDeepStrictEqual(existing, next);
    if (!(options.skipFieldOnlyManifest && onlyTheField)) next.harnesses = selection.record;
    await saveManifest(projectRoot, next);
    for (const rewrite of packIds.rewrites) logger.info(formatPackIdRewrite(rewrite));
    for (const id of retiredSkills.dropped) logger.info(formatRetiredSkillDrop(id));
    logApplyStats(stats);
    if (ignoreLines.length > 0) {
      const count = `${ignoreLines.length} line${ignoreLines.length === 1 ? "" : "s"}`;
      console.log(`${GITIGNORE_REL}: added ${count} for the kit's own local files`);
      for (const line of ignoreLines) console.log(`  + ${line}`);
    }
    // State the version actually written: a run that changes no version is a
    // legitimate outcome, but it must not read the same as one that bumps.
    const transition =
      next.version === existing.version
        ? `unchanged at v${next.version}`
        : `v${existing.version} → v${next.version}`;
    logger.success(`Update complete: ${transition} (L3 protected paths left untouched).`);
    await feedInstallsRegistry(projectRoot);
    if (options.syncPathCli) {
      const sync = await syncPathCliToRuntime({
        runtimeVersion: KIT_VERSION,
        ...(options.syncPathCli === "print" ? { autoInstall: false } : {}),
      });
      for (const line of sync.lines) console.log(line);
    }
    for (const line of closing) console.warn(line);
    return {
      status: "applied",
      fromVersion: existing.version,
      toVersion: next.version,
      stats,
      claudeWritten,
      ignoreLines,
    };
  } finally {
    await registry.unlock?.();
  }
}
