import { KIT_DIR, KIT_PATHS, KIT_SOURCE_DIR, KIT_SOURCE_PATHS } from "../utils/kit-paths.js";

/**
 * Shared relative paths for registry-owned kit files.
 * POSIX literals so error messages and joins stay stable across OS.
 */

/** Index file under a registry root (`registry/registry.json`). */
export const REGISTRY_INDEX_REL = "registry/registry.json";

type ShippedPaths = Readonly<Record<keyof typeof KIT_SOURCE_PATHS, string>>;

/** `rel` with its most specific kit folder in `from` replaced by the same key of `to`. */
function moveKitPath(
  rel: string,
  from: { dir: string; paths: ShippedPaths },
  to: { dir: string; paths: ShippedPaths },
): string {
  let best: { from: string; to: string } | null = null;
  for (const key of Object.keys(from.paths) as (keyof ShippedPaths)[]) {
    const dir = from.paths[key];
    const holds = rel === dir || rel.startsWith(`${dir}/`);
    if (holds && dir.length > (best?.from.length ?? 0)) best = { from: dir, to: to.paths[key] };
  }
  // A kit file outside every named folder only changes root.
  if (!best && rel.startsWith(`${from.dir}/`)) best = { from: from.dir, to: to.dir };
  return best ? best.to + rel.slice(best.from.length) : rel;
}

const SOURCE = { dir: KIT_SOURCE_DIR, paths: KIT_SOURCE_PATHS };
const TARGET = { dir: KIT_DIR, paths: KIT_PATHS.kit };

/** True when a registry source (L0 row, pack member) names a file in the kit folder. */
export function isKitSource(sourceRel: string): boolean {
  return sourceRel.startsWith(`${KIT_SOURCE_DIR}/`);
}

/**
 * Where a registry file lands in the repository. The only place that turns a source path into
 * a target path: registry data (`pack.json`, L0 sources) names the source, callers write to
 * this. A path outside the kit folder (`autogit/`, `git-hooks/`) is its own target.
 */
export function installTargetOf(sourceRel: string): string {
  return moveKitPath(sourceRel, SOURCE, TARGET);
}

/** Inverse of `installTargetOf`: the registry path of a kit file in the repository. */
export function registrySourceOf(targetRel: string): string {
  return moveKitPath(targetRel, TARGET, SOURCE);
}
