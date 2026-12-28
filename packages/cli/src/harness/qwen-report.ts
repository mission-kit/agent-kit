/** What `doctor` says about the Qwen Code files. Read-only. */
import { readFile } from "node:fs/promises";
import path from "node:path";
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
import { cliCommand } from "../lifecycle/npx-run.js";
import { fileExists } from "../utils/fs.js";
import { qwenCommandName } from "../utils/qwen-commands.js";
import { assessGuardCli, assessPointers, missingHookMarkers } from "./pointer-report.js";
import { hasQwenKitFiles, qwenOnPath } from "./qwen-detect.js";
import { qwenHome, readQwenHooksDecision } from "./qwen-user-state.js";
import type { HarnessAdvisory } from "./types.js";
import { updateWithHarness } from "./update-flags.js";

/** Whether the hooks are in the file, and whether this person lets Qwen Code run them. */
async function assessHooks(root: string, update: string): Promise<string[]> {
  const settings = await readFile(path.join(root, QWEN_SETTINGS_REL), "utf8").catch(() => "");
  const missing = await missingHookMarkers(root, settings, {
    ledgerRel: QWEN_SETTINGS_LEDGER_REL,
    markers: QWEN_HOOK_MARKERS,
  });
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
    out.push(...(await assessGuardCli(root, "Qwen Code", "qwen")));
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
    ...(await assessPointers(root, update, {
      displayName: "Qwen Code",
      pointerNoun: "commands",
      pointersDirRel: QWEN_COMMANDS_DIR_REL,
      adapterMarker: QWEN_ADAPTER_MARKER,
      relPath: qwenAdapterRel,
      render: renderQwenCommandAdapter,
      typed: (name) => `/${qwenCommandName(name)}`,
    })),
    ...(await assessExtension()),
  ];
  return lines.map((text) => ({ text }));
}
