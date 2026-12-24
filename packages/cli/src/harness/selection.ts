/**
 * The one place that turns `--<id>` / `--no-<id>`, the manifest field `harnesses` and
 * detection into the harnesses a run writes and the list it records.
 *
 * - A positive flag selects exactly the named harnesses; negative flags and detection are
 *   not read then.
 * - `--no-<id>` takes one harness out.
 * - Without a flag, `install` selects what is recorded plus what it detects. `update` keeps to
 *   the recorded list and only names a harness it detects outside it.
 * - A manifest without the field gets the list from the files the kit wrote plus detection,
 *   which is what `update` selected before the field existed. Detection does not count for a
 *   harness the kit gained later (`sinceHarnessList`).
 */
import { cliCommand } from "../lifecycle/npx-run.js";
import { MANIFEST_RELATIVE_PATH } from "../manifest/types.js";
import { logger } from "../utils/logger.js";
import { HARNESSES } from "./registry.js";
import type { Harness, HarnessDetectOptions } from "./types.js";

export interface SelectHarnessesInput {
  command: "install" | "update";
  /** Harness flags by id (`harnessFlags`); absent means no flag. */
  flags: Readonly<Record<string, boolean | undefined>>;
  /** Manifest `harnesses`; undefined without a manifest or without the field. */
  recorded?: readonly string[];
  detect?: HarnessDetectOptions;
  /** Tests only. */
  harnesses?: readonly Harness[];
}

export interface HarnessDecision {
  harness: Harness;
  /** Write this harness. */
  selected: boolean;
  /** Not written by a choice or a refusal: `update` reports how its files differ. */
  reportDrift: boolean;
  /** Selected only for this other tool, which reads the files of the harness. */
  reader?: string;
}

export interface HarnessNotice {
  text: string;
  warn?: boolean;
}

export interface HarnessSelection {
  decisions: HarnessDecision[];
  /** The manifest list after this run, ids unknown to this CLI included. */
  record: string[];
  notices: HarnessNotice[];
}

/** `--a --b` for the ids, in registry order. */
export function flagsFor(ids: readonly string[], harnesses: readonly Harness[]): string {
  return harnesses
    .filter(({ id }) => ids.includes(id))
    .map(({ id }) => `--${id}`)
    .join(" ");
}

/** Recorded ids this CLI has no harness for, once each. */
export function unknownHarnessIds(
  recorded: readonly string[],
  harnesses: readonly Harness[] = HARNESSES,
): string[] {
  return [...new Set(recorded)].filter((id) => !harnesses.some((harness) => harness.id === id));
}

export function formatUnknownHarnesses(ids: readonly string[]): string {
  return `${MANIFEST_RELATIVE_PATH} lists harnesses this CLI does not know: ${ids.join(", ")}. They stay in the list; a newer CLI may have written them.`;
}

/** First tool found that reads the files of `harness`. */
async function detectReader(harness: Harness, options: HarnessDetectOptions) {
  for (const reader of harness.readers ?? []) {
    const source = await reader.detect(options);
    if (source) return { ...reader, source };
  }
  return null;
}

export async function selectHarnesses(
  rootDir: string,
  { command, flags, recorded, detect = {}, harnesses = HARNESSES }: SelectHarnessesInput,
): Promise<HarnessSelection> {
  const decisions: HarnessDecision[] = [];
  const notices: HarnessNotice[] = [];
  const kept: string[] = [];
  /** Detected on `update`, outside the recorded list. */
  const offers: Array<{ id: string; text: string }> = [];
  let refused = false;
  const byFlag = harnesses.some(({ id }) => flags[id] === true);
  const addsDetected = command === "install" || recorded === undefined;

  for (const harness of harnesses) {
    const { id, displayName } = harness;
    const had = recorded ? recorded.includes(id) : await harness.hasFiles(rootDir);

    if (byFlag || flags[id] === false) {
      const selected = flags[id] === true;
      if (selected) kept.push(id);
      else if (had) {
        notices.push({
          text: `${displayName} is out of the harness list: its files stay as they are and \`update\` no longer refreshes them (${harness.owns.join(", ")}).`,
        });
      }
      decisions.push({ harness, selected, reportDrift: !byFlag });
      continue;
    }

    const found = await harness.detect(rootDir, detect);
    const reader = found || had ? null : await detectReader(harness, detect);
    const listed = recorded
      ? `${displayName} is listed in ${MANIFEST_RELATIVE_PATH}`
      : `${displayName} files of the kit found`;
    const lead = found
      ? `${displayName} detected (${found.source})`
      : reader
        ? `${reader.displayName} detected (${reader.source})`
        : listed;
    // A reader never extends an update: that run writes what earlier versions wrote.
    const detects = addsDetected && !(command === "update" && harness.sinceHarnessList);
    const wanted = had || (found && detects) || (reader && command === "install");
    if (!wanted) {
      if (found || reader) {
        const missing = found
          ? "it is not in the harness list"
          : `it reads the ${displayName} files, which are not in the harness list`;
        offers.push({ id, text: `${lead}, but ${missing}: nothing was written.` });
      }
      decisions.push({ harness, selected: false, reportDrift: false });
      continue;
    }

    const refusal = await harness.refusal(rootDir, detect);
    if (refusal) {
      refused = true;
      // A problem to fix does not change the list; protecting the files is an answer.
      if (had || refusal.warn) kept.push(id);
      notices.push({ text: `${lead}, but ${refusal.reason}`, warn: refusal.warn });
      decisions.push({ harness, selected: false, reportDrift: true });
      continue;
    }
    kept.push(id);
    notices.push({
      text: reader
        ? `${lead}: including the ${displayName} files, which ${reader.displayName} reads${reader.note ? ` ${reader.note}` : ""}. Use --no-${id} to leave them out.`
        : `${addsDetected ? lead : listed}: including its slash commands and hooks. Use --no-${id} to leave them out.`,
    });
    decisions.push({
      harness,
      selected: true,
      reportDrift: false,
      ...(reader ? { reader: reader.displayName } : {}),
    });
  }

  for (const { id, text } of offers) {
    // A positive flag sets the whole list, so the line repeats what is already in it.
    notices.push({
      text: `${text} Use ${flagsFor([...kept, id], harnesses)} to add ${harnesses.find((h) => h.id === id)?.displayName}.`,
    });
  }
  const available = harnesses.filter(({ id }) => flags[id] !== false).map(({ id }) => id);
  const nothingFound = kept.length + offers.length === 0 && !refused;
  if (addsDetected && nothingFound && available.length > 0) {
    notices.push({
      text: `No supported coding agent detected: only the kit core is installed. Add one with ${available.map((id) => `--${id}`).join(" or ")}.`,
    });
  }
  const unknown = unknownHarnessIds(recorded ?? [], harnesses);
  if (unknown.length > 0) notices.push({ text: formatUnknownHarnesses(unknown) });
  return { decisions, record: [...kept, ...unknown], notices };
}

export interface RecordedHarnessesReport {
  /** The manifest list; null for a manifest without the field. */
  recorded: string[] | null;
  /** One line for `doctor`. */
  summary: string;
  advisories: string[];
}

/** `doctor`: the recorded list against the files in the repository. Read-only. */
export async function reportRecordedHarnesses(
  rootDir: string,
  recorded: readonly string[] | undefined,
  harnesses: readonly Harness[] = HARNESSES,
): Promise<RecordedHarnessesReport> {
  if (!recorded) {
    return {
      recorded: null,
      summary: `not recorded in ${MANIFEST_RELATIVE_PATH} yet (the next update records them)`,
      advisories: [],
    };
  }
  const advisories: string[] = [];
  const known = harnesses.filter(({ id }) => recorded.includes(id));
  for (const harness of harnesses) {
    const { id, displayName } = harness;
    const listed = known.includes(harness);
    if (listed === (await harness.hasFiles(rootDir))) continue;
    advisories.push(
      listed
        ? `${displayName} is listed in ${MANIFEST_RELATIVE_PATH}, but its files are not here. Run \`${cliCommand("update")}\` to write them, or \`${cliCommand(`update --no-${id}`)}\` to take it out of the list.`
        : `Files of the kit for ${displayName} are here, but ${MANIFEST_RELATIVE_PATH} does not list it, so \`update\` does not refresh them. Run \`${cliCommand(`update ${flagsFor([...recorded, id], harnesses)}`)}\` to add it, or delete the files.`,
    );
  }
  const unknown = unknownHarnessIds(recorded, harnesses);
  if (unknown.length > 0) advisories.push(formatUnknownHarnesses(unknown));
  return {
    recorded: [...recorded],
    summary: [...known.map((h) => h.displayName), ...unknown].join(", ") || "none (kit core only)",
    advisories,
  };
}

export function logHarnessNotices(notices: readonly HarnessNotice[]): void {
  for (const { text, warn } of notices) {
    if (warn) logger.warn(text);
    else logger.info(text);
  }
}
