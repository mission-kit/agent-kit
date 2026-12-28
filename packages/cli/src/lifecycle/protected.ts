import {
  type AgentKitManifest,
  CONTEXT_SESSION_GLOBS,
  DEFAULT_PROTECTED_PATHS,
  LEGACY_CONTEXT_PROTECTED_GLOB,
} from "../manifest/types.js";
import { matchesAnyGlob, normalizeRelPath } from "./glob.js";

/**
 * Expand legacy `.cursor/context/**` into session-only globs so L0 can ship
 * `.cursor/context/templates/**` and `config.example.json`.
 */
export function normalizeProtectedGlobs(globs: readonly string[]): string[] {
  const out: string[] = [];
  let sawLegacyContext = false;
  for (const raw of globs) {
    const g = normalizeRelPath(raw);
    if (g === LEGACY_CONTEXT_PROTECTED_GLOB) {
      sawLegacyContext = true;
      continue;
    }
    out.push(g);
  }
  if (sawLegacyContext) {
    out.push(...CONTEXT_SESSION_GLOBS);
  }
  return [...new Set(out)];
}

/** Globs that `update` / install must never overwrite. */
export function resolveProtectedGlobs(manifest: AgentKitManifest | null | undefined): string[] {
  const fromManifest = manifest?.protected ?? [];
  const overrides = (manifest?.overrides ?? []).map((o) => o.path);
  const merged = [...DEFAULT_PROTECTED_PATHS, ...fromManifest, ...overrides];
  return normalizeProtectedGlobs(merged);
}

/**
 * The manifest's protected entries and overrides, split by who put them there: `kit` holds what
 * `install` lists by itself, `yours` the rest. An entry you added for a path that `install`
 * also lists counts as `kit`; the file does not record the difference.
 */
export function splitProtected(
  manifest: AgentKitManifest,
  kitPaths: readonly string[],
): { yours: string[]; kit: string[] } {
  const listed = [
    ...(manifest.protected ?? []),
    ...(manifest.overrides ?? []).map((override) => override.path),
  ].map(normalizeRelPath);
  const defaults: readonly string[] = [...DEFAULT_PROTECTED_PATHS, LEGACY_CONTEXT_PROTECTED_GLOB];
  const overrides = new Set((manifest.overrides ?? []).map((o) => normalizeRelPath(o.path)));
  const isKit = (entry: string) =>
    !overrides.has(entry) &&
    (defaults.includes(entry) ||
      kitPaths.some((own) => (own.endsWith("/") ? entry.startsWith(own) : entry === own)));
  const unique = [...new Set(listed)];
  return { yours: unique.filter((e) => !isKit(e)), kit: unique.filter(isKit) };
}

export function isProtectedPath(relPath: string, globs: readonly string[]): boolean {
  return matchesAnyGlob(relPath, globs);
}
