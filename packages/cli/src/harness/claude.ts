/**
 * Claude Code: `.claude/commands/<name>.md` pointers and the hooks and permission rows in
 * `.claude/settings.json` (ADR 2026-08-13_claude-cli-kit-load-bootstrap.md).
 */
import {
  CLAUDE_COMMANDS_DIR_REL,
  type ClaudeCommandAdapterResult,
  generateClaudeCommandAdapters,
} from "../generator/claude-command-adapters.js";
import {
  CLAUDE_SETTINGS_REL,
  formatClaudeSettingsDrift,
  formatMergeAllowFailClosed,
  formatMergeAllowNoCli,
  formatPermissionsChanged,
  planClaudeSettingsDrift,
  type WriteSessionStartHookResult,
  writeClaudeSessionStartHook,
} from "../generator/claude-session-start-hook.js";
import { CLAUDE_SETTINGS_LEDGER_REL } from "../generator/claude-settings-ledger.js";
import { formatHooksOffBlock } from "../lifecycle/hook-cli.js";
import { cliCommand } from "../lifecycle/npx-run.js";
import { isProtectedPath } from "../lifecycle/protected.js";
import { logger } from "../utils/logger.js";
import {
  detectClaudeHarness,
  grokBuildReader,
  hasClaudeKitFiles,
  refuseClaude,
} from "./claude-detect.js";
import { removeClaude } from "./claude-remove.js";
import { reportClaude } from "./claude-report.js";
import type { Harness, HarnessContext, HarnessRefreshResult, HarnessWriteResult } from "./types.js";
import { updateWithHarness } from "./update-flags.js";

/** Each allow/deny row the settings merge changed, and why a merge row was held back (issue #172). */
function printPermissionLines(settings: WriteSessionStartHookResult, applyCommand: string): void {
  const changed = formatPermissionsChanged(settings.permissionChanges ?? [], {
    mergeAllowWithoutGuard: settings.mergeAllowWithoutGuard ?? [],
    mergeAllowDropped: settings.mergeAllowDropped,
    hookCliMissing: settings.hookCliMissing,
  });
  for (const line of changed) console.log(line);
  for (const line of formatMergeAllowFailClosed(settings)) logger.warn(line);
  for (const line of formatMergeAllowNoCli(settings, cliCommand(applyCommand))) {
    logger.warn(line);
  }
}

async function write({ rootDir, mergeAllowGate }: HarnessContext): Promise<HarnessWriteResult> {
  const files: HarnessWriteResult["files"] = [];
  const skippedSymlink: string[] = [];
  for (const adapter of await generateClaudeCommandAdapters(rootDir)) {
    files.push({
      path: adapter.relativePath,
      status:
        adapter.status === "skipped-symlink"
          ? "unavailable"
          : adapter.status === "preserved-customized"
            ? "skipped-customized"
            : "applied",
    });
    if (adapter.status === "skipped-symlink") skippedSymlink.push(adapter.relativePath);
  }

  const settings = await writeClaudeSessionStartHook(rootDir, { mergeAllowGate });
  const failed = settings.status === "unavailable" || settings.status === "skipped-symlink";
  files.push({ path: settings.relativePath, status: failed ? "unavailable" : "applied" });
  if (settings.status === "skipped-symlink") skippedSymlink.push(settings.relativePath);
  printPermissionLines(settings, await updateWithHarness(rootDir, "claude"));
  if (settings.ledgerPath) files.push({ path: settings.ledgerPath, status: "applied" });

  return {
    files,
    skippedSymlink,
    manualSteps: settings.status === "unavailable" ? settings.instructions : undefined,
    mergeAllowWithoutCli: settings.mergeAllowWithoutCli,
  };
}

/** Writes only the Claude Code set: settings.json, its ledger and the adapters. */
async function refresh({
  rootDir,
  protectedGlobs = [],
  mergeAllowGate,
  selected,
}: HarnessContext & { selected: boolean }): Promise<HarnessRefreshResult> {
  if (!selected) {
    await printSettingsDrift(rootDir, protectedGlobs);
    return { written: [] };
  }
  const written: string[] = [];
  let closing: string[] | undefined;
  const settings = await writeClaudeSessionStartHook(rootDir, {
    authorized: true,
    mergeAllowGate,
  });
  if (settings.status === "skipped-symlink") {
    return {
      written,
      failure: `Claude settings not written: ${CLAUDE_SETTINGS_REL}, .claude/ or the ledger resolves outside the project (symlink). Nothing was changed there.`,
    };
  }
  if (settings.status === "unavailable") {
    logger.warn(settings.instructions ?? `${CLAUDE_SETTINGS_REL} could not be merged.`);
  } else {
    console.log(`Claude settings ${settings.status}: ${settings.relativePath}`);
    if (settings.status !== "unchanged") written.push(settings.relativePath);
    if (settings.ledgerPath) written.push(settings.ledgerPath);
    printPermissionLines(settings, await updateWithHarness(rootDir, "claude"));
    if (settings.hookCliMissing) closing = formatHooksOffBlock(settings.mergeAllowWithoutCli ?? []);
  }

  // Overlay-safe: writes only .claude/commands/* and the shared managed-hash ledger.
  const adapters = await generateClaudeCommandAdapters(rootDir);
  const skipped = adapters.filter((a) => a.status === "skipped-symlink");
  if (skipped.length > 0) {
    return {
      written,
      failure: `Claude command adapters not written for: ${skipped.map((a) => a.relativePath).join(", ")} (symlink outside the project). Nothing was changed there.`,
    };
  }
  if (adapters.length > 0) console.log(formatAdapterSummary(adapters));
  for (const adapter of adapters) {
    if (adapter.status === "applied" || adapter.status === "refreshed") {
      written.push(adapter.relativePath);
    }
  }
  return { written, closing };
}

/** Report-only: never writes settings.json or the ledger (--no-claude, or a refusal). */
async function printSettingsDrift(
  rootDir: string,
  protectedGlobs: readonly string[],
): Promise<void> {
  const drift = await planClaudeSettingsDrift(rootDir);
  if (!drift) return;
  const protectedPath = isProtectedPath(CLAUDE_SETTINGS_REL, protectedGlobs);
  const applyCommand = await updateWithHarness(rootDir, "claude");
  for (const line of formatClaudeSettingsDrift(drift, { protectedPath, applyCommand })) {
    console.log(line);
  }
}

function formatAdapterSummary(results: ClaudeCommandAdapterResult[]): string {
  const count = (status: ClaudeCommandAdapterResult["status"]) =>
    results.filter((r) => r.status === status).length;
  const parts = [
    `${count("applied")} written`,
    `${count("refreshed")} refreshed`,
    `${count("unchanged")} unchanged`,
  ];
  const customized = count("preserved-customized");
  if (customized > 0) parts.push(`${customized} preserved (customized)`);
  return `Claude command adapters: ${parts.join(", ")} (.claude/commands/)`;
}

export const claudeHarness: Harness = {
  id: "claude",
  displayName: "Claude Code",
  owns: [`${CLAUDE_COMMANDS_DIR_REL}/`, CLAUDE_SETTINGS_REL, CLAUDE_SETTINGS_LEDGER_REL],
  detect: detectClaudeHarness,
  refusal: refuseClaude,
  hasFiles: hasClaudeKitFiles,
  readers: [grokBuildReader],
  plan: async () => ({
    where: ".claude/",
    writes: [
      `${CLAUDE_COMMANDS_DIR_REL}/<command>.md (one adapter per kit command)`,
      `${CLAUDE_SETTINGS_REL} (SessionStart and PreToolUse(Bash) hooks, permission rows)`,
    ],
  }),
  write,
  refresh,
  report: reportClaude,
  remove: removeClaude,
};
