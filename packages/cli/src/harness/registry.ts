/** The harnesses the kit supports. `selection.ts` decides which of them a run writes. */
import { claudeHarness } from "./claude.js";
import { codexHarness } from "./codex.js";
import { qwenHarness } from "./qwen.js";
import type { Harness, HarnessAdvisory, HarnessId } from "./types.js";

/** Order of detection notices, writes and advisories. */
export const HARNESSES: readonly Harness[] = [claudeHarness, qwenHarness, codexHarness];

/** `--<id>` / `--no-<id>` as true / false; absent means no flag. */
export type HarnessFlags = { [id in HarnessId]?: boolean };

/** The harness flags among the arguments of a command. */
export function harnessFlags(args: Readonly<Record<string, unknown>>): HarnessFlags {
  const flags: HarnessFlags = {};
  for (const { id } of HARNESSES) {
    const value = args[id];
    if (typeof value === "boolean") flags[id] = value;
  }
  return flags;
}

export function harnessesById(ids: readonly HarnessId[]): Harness[] {
  return HARNESSES.filter((harness) => ids.includes(harness.id));
}

/** Every harness's `doctor` advisories. */
export async function reportHarnesses(rootDir: string): Promise<HarnessAdvisory[]> {
  const advisories: HarnessAdvisory[] = [];
  for (const harness of HARNESSES) advisories.push(...(await harness.report(rootDir)));
  return advisories;
}
