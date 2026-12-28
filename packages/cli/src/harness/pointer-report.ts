/** `doctor` checks shared by the harnesses of `pointer-harness.ts`. Read-only. */
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  discoverInstalledCommands,
  type SourceCommand,
} from "../generator/claude-command-adapters.js";
import { loadClaudeSettingsLedger } from "../generator/claude-settings-ledger.js";
import type { GuardShellHookFormat } from "../hooks/format-guard-shell.js";
import { NPX_CLI_PREFIX } from "../lifecycle/npx-run.js";
import { contentHash, loadManagedHashLedger } from "../lifecycle/overlay.js";
import { probeGuardHook } from "./guard-probe.js";

export interface PointerReportSpec {
  displayName: string;
  /** What the pointers are in this agent: "commands", "skills". */
  pointerNoun: string;
  pointersDirRel: string;
  adapterMarker: string;
  relPath(commandName: string): string;
  render(command: SourceCommand): string;
  /** The command as the person types it in this agent. */
  typed(commandName: string): string;
}

/** Pointers that are not there, and unedited ones that no longer match their command. */
export async function assessPointers(
  root: string,
  update: string,
  spec: PointerReportSpec,
): Promise<string[]> {
  const commands = await discoverInstalledCommands(root);
  const ledger = await loadManagedHashLedger(root);
  const missing: string[] = [];
  const stale: string[] = [];
  for (const command of commands) {
    const rel = spec.relPath(command.name);
    const text = await readFile(path.join(root, rel), "utf8").catch(() => null);
    if (text === null) missing.push(spec.typed(command.name));
    else if (
      text.includes(spec.adapterMarker) &&
      text !== spec.render(command) &&
      contentHash(text) === ledger.hashes[rel]
    ) {
      stale.push(spec.typed(command.name));
    }
  }
  const list = (names: string[]) =>
    `${names.slice(0, 3).join(", ")}${names.length > 3 ? `, +${names.length - 3} more` : ""}`;
  const line = (state: string, names: string[], verb: string) =>
    `${spec.displayName} ${spec.pointerNoun} ${state} in \`${spec.pointersDirRel}/\`: ${names.length} of ${commands.length} (${list(names)}). ${update} to ${verb} them.`;
  return [
    ...(missing.length > 0 ? [line("missing", missing, "write")] : []),
    ...(stale.length > 0 ? [line("out of date", stale, "refresh")] : []),
  ];
}

/** Kit hooks that are not in the settings text and that the user did not delete. */
export async function missingHookMarkers(
  root: string,
  settings: string,
  { ledgerRel, markers }: { ledgerRel: string; markers: readonly string[] },
): Promise<string[]> {
  const ledger = await loadClaudeSettingsLedger(root, ledgerRel).catch(() => null);
  return markers.filter(
    (marker) =>
      !settings.includes(marker) && !ledger?.hookEntriesWritten.some((h) => h.marker === marker),
  );
}

/** Whether the CLI the hooks find is there and denies what it should. */
export async function assessGuardCli(
  root: string,
  displayName: string,
  format: Exclude<GuardShellHookFormat, "cursor">,
): Promise<string[]> {
  const probe = await probeGuardHook(root, format);
  if (probe === "no-cli") {
    return [
      `${displayName} hooks are installed but no \`missionkit\` or \`agent-kit\` CLI was found, so they do nothing. Install the CLI: \`${NPX_CLI_PREFIX} setup-global\`.`,
    ];
  }
  if (probe === "stale") {
    return [
      `${displayName} shell guard: the CLI the hooks run is too old or a stale build and denies nothing; update the CLI / rebuild.`,
    ];
  }
  return [];
}
