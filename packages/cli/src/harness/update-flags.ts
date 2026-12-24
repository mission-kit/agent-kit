import { loadAgentKitManifest } from "../manifest/index.js";
import { HARNESS_IDS, type HarnessId } from "./types.js";

/** The recorded ids this CLI knows; empty without a list, or with a manifest it cannot read. */
export async function recordedHarnessIds(rootDir: string): Promise<HarnessId[]> {
  const manifest = await loadAgentKitManifest(rootDir).catch(() => null);
  return HARNESS_IDS.filter((id) => manifest?.harnesses?.includes(id));
}

/**
 * `update --<id>` for text that recommends it. A positive flag sets the whole list, so the
 * other recorded harnesses go along: without them the command would take those out.
 */
export async function updateWithHarness(rootDir: string, id: HarnessId): Promise<string> {
  const recorded = await recordedHarnessIds(rootDir);
  const flags = HARNESS_IDS.filter((other) => other === id || recorded.includes(other));
  return `update ${flags.map((flag) => `--${flag}`).join(" ")}`;
}
