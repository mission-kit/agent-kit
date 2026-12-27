import path from "node:path";
import { customizedTargets } from "../generator/personalization.js";
import type { AgentKitManifest } from "../manifest/types.js";
import { isConsumerOverlayPath } from "./overlay.js";
import { isRealWriteTargetContained } from "./paths.js";
import { managedPairs } from "./targets.js";

/**
 * Files that were here before the kit where `next` brings one of the same name that `before`, the
 * manifest so far, did not. They are not the kit's to replace. In the overlay folders the hashes
 * decide. Without a manifest every such file counts, also one that an older kit wrote: a hash
 * ledger alone can come from an install that stopped halfway, and does not tell whose the file is.
 */
export async function filesFromBefore(
  registryRoot: string,
  projectRoot: string,
  next: AgentKitManifest,
  before: AgentKitManifest | null,
): Promise<string[]> {
  const known = new Set(
    before ? (await managedPairs(registryRoot, before)).pairs.map((pair) => pair.targetRel) : [],
  );
  const { pairs } = await managedPairs(registryRoot, next);
  const added = pairs.filter(
    ({ targetRel }) => !known.has(targetRel) && !isConsumerOverlayPath(targetRel),
  );
  const count = (rels: readonly string[], rel: string) => rels.filter((it) => it === rel).length;
  const targets = added.map((pair) => pair.targetRel);
  const differing = await customizedTargets(registryRoot, projectRoot, added);
  const kept: string[] = [];
  for (const rel of new Set(differing)) {
    // The core and a pack can both write a file. Equal to one of them, it is the kit's.
    if (count(differing, rel) < count(targets, rel)) continue;
    // A path that leaves the project through a link is the error of the write that follows.
    if (await isRealWriteTargetContained(projectRoot, path.join(projectRoot, rel))) kept.push(rel);
  }
  return kept;
}

export function formatKeptFiles(kept: readonly string[], manifestPath: string): string {
  return `Kept ${kept.length} file(s) that were already here and differ from the kit's: ${kept.join(", ")}. They are yours, or an older kit wrote them. The kit's version is not installed. To take it, delete the file and its line in "protected" of ${manifestPath}, then run update.`;
}
