/** What `doctor` says about the Qwen Code files. Read-only. */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { discoverInstalledCommands } from "../generator/claude-command-adapters.js";
import { loadClaudeSettingsLedger } from "../generator/claude-settings-ledger.js";
import {
  QWEN_ADAPTER_MARKER,
  QWEN_COMMANDS_DIR_REL,
  qwenAdapterRel,
  renderQwenCommandAdapter,
} from "../generator/qwen-command-adapters.js";
import {
  QWEN_GUARD_MARKER,
  QWEN_HOOK_MARKERS,
  QWEN_SETTINGS_LEDGER_REL,
  QWEN_SETTINGS_REL,
} from "../generator/qwen-settings.js";
import { cliCommand, NPX_CLI_PREFIX } from "../lifecycle/npx-run.js";
import { contentHash, loadManagedHashLedger } from "../lifecycle/overlay.js";
import { fileExists } from "../utils/fs.js";
import { probeGuardHook } from "./guard-probe.js";
import { hasQwenKitFiles, qwenOnPath } from "./qwen-detect.js";
import { qwenHome, readQwenHooksDecision } from "./qwen-user-state.js";
import type { HarnessAdvisory } from "./types.js";
import { updateWithHarness } from "./update-flags.js";

/** Pointers that are not there, and unedited ones that no longer match their command. */
async function assessPointers(root: string, update: string): Promise<string[]> {
  const commands = await discoverInstalledCommands(root);
  const ledger = await loadManagedHashLedger(root);
  const missing: string[] = [];
  const stale: string[] = [];
  for (const command of commands) {
    const rel = qwenAdapterRel(command.name);
    const slash = `/${path.posix.basename(rel, ".md")}`;
    const text = await readFile(path.join(root, rel), "utf8").catch(() => null);
    if (text === null) missing.push(slash);
    else if (
      text.includes(QWEN_ADAPTER_MARKER) &&
      text !== renderQwenCommandAdapter(command) &&
      contentHash(text) === ledger.hashes[rel]
    ) {
      stale.push(slash);
    }
  }
  const list = (names: string[]) =>
    `${names.slice(0, 3).join(", ")}${names.length > 3 ? `, +${names.length - 3} more` : ""}`;
  const out: string[] = [];
  if (missing.length > 0) {
    out.push(
      `Qwen Code commands missing in \`${QWEN_COMMANDS_DIR_REL}/\`: ${missing.length} of ${commands.length} (${list(missing)}). ${update} to write them.`,
    );
  }
  if (stale.length > 0) {
    out.push(
      `Qwen Code commands out of date in \`${QWEN_COMMANDS_DIR_REL}/\`: ${stale.length} of ${commands.length} (${list(stale)}). ${update} to refresh them.`,
    );
  }
  return out;
}

/** Whether the hooks are in the file, and whether this person lets Qwen Code run them. */
async function assessHooks(root: string, update: string): Promise<string[]> {
  const settings = await readFile(path.join(root, QWEN_SETTINGS_REL), "utf8").catch(() => "");
  const ledger = await loadClaudeSettingsLedger(root, QWEN_SETTINGS_LEDGER_REL).catch(() => null);
  const missing = QWEN_HOOK_MARKERS.filter(
    (marker) =>
      !settings.includes(marker) && !ledger?.hookEntriesWritten.some((h) => h.marker === marker),
  );
  const out: string[] = [];
  // On a machine without Qwen Code there is no decision to look for.
  const used = (await qwenOnPath()) !== null || (await fileExists(qwenHome()));
  if (used && QWEN_HOOK_MARKERS.some((marker) => settings.includes(marker))) {
    const { state, approvalsPath } = await readQwenHooksDecision(root);
    if (state === "untrusted") {
      out.push(
        "Qwen Code does not trust this folder, so its hooks do not run and there is no session context and no shell guard: start `qwen` here and choose to trust the folder.",
      );
    } else if (state === "undecided") {
      out.push(
        "Qwen Code hooks wait for your approval, so there is no session context and no shell guard yet: start `qwen` here and approve the project hooks when it asks.",
      );
    } else if (state === "rejected") {
      out.push(
        `Qwen Code hooks were rejected for this folder, so there is no session context and no shell guard: to change that, remove this folder's entry from \`${approvalsPath}\`, start \`qwen\` here and approve them.`,
      );
    }
  }
  if (missing.length > 0) {
    out.push(
      `Qwen Code hooks missing in \`${QWEN_SETTINGS_REL}\` (${missing.map((m) => `\`${m}\``).join(", ")}): ${update} to add them, or to see the steps by hand when that file has comments.`,
    );
  }
  if (settings.includes(QWEN_GUARD_MARKER)) {
    const probe = await probeGuardHook(root, "qwen");
    if (probe === "no-cli") {
      out.push(
        `Qwen Code hooks are installed but no \`missionkit\` or \`agent-kit\` CLI was found, so they do nothing. Install the CLI: \`${NPX_CLI_PREFIX} setup-global\`.`,
      );
    } else if (probe === "stale") {
      out.push(
        "Qwen Code shell guard: the CLI the hooks run is too old or a stale build and denies nothing; update the CLI / rebuild.",
      );
    }
  }
  return out;
}

/** The user-level extension built from the kit adds the same commands a second time. */
async function assessExtension(): Promise<string[]> {
  const dir = path.join(qwenHome(), "extensions", "agent-kit");
  if (!(await fileExists(path.join(dir, "commands")))) return [];
  return [
    "The Qwen Code extension `agent-kit` is installed for your user, so the kit's commands and session context load twice here: `qwen extensions uninstall agent-kit` removes it, and the files in this repository stay.",
  ];
}

/** `Harness.report` of Qwen Code: silent without the kit's files. */
export async function reportQwen(rootDir: string): Promise<HarnessAdvisory[]> {
  const root = path.resolve(rootDir);
  if (!(await hasQwenKitFiles(root))) return [];
  const update = `Run \`${cliCommand(await updateWithHarness(root, "qwen"))}\``;
  const lines = [
    ...(await assessHooks(root, update)),
    ...(await assessPointers(root, update)),
    ...(await assessExtension()),
  ];
  return lines.map((text) => ({ text }));
}
