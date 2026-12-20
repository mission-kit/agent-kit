import { readdir } from "node:fs/promises";
import path from "node:path";
import { L0_ARTIFACTS } from "../lifecycle/l0.js";
import { loadManagedHashLedger } from "../lifecycle/overlay.js";
import { MANIFEST_RELATIVE_PATH } from "../manifest/types.js";
import type { IdeDetection } from "../types.js";
import { fileExists } from "../utils/fs.js";

/**
 * Files only Cursor (or its users) create. Agent Kit writes none of them, so
 * they stay a real signal after `install` has created `.cursor/` itself.
 */
export const CURSOR_SIGNAL_PATHS = [
  ".cursorrules",
  ".cursorignore",
  ".cursorindexingignore",
  path.join(".cursor", "mcp.json"),
  path.join(".cursor", "environment.json"),
] as const;

async function anyExists(rootDir: string, rels: readonly string[]): Promise<boolean> {
  const hits = await Promise.all(rels.map((rel) => fileExists(path.join(rootDir, rel))));
  return hits.some(Boolean);
}

/** Cursor folders whose entries the kit writes by name: anything else there is the user's own. */
const CURSOR_OWNED_DIRS = [".cursor/rules", ".cursor/commands"] as const;

/**
 * True when `.cursor/rules/` or `.cursor/commands/` holds a file the kit did not
 * write: not an L0 target and not in the managed-hash ledger (packs, skills).
 */
export async function hasUserCursorFiles(rootDir: string): Promise<boolean> {
  const kit = new Set<string>(L0_ARTIFACTS.map((artifact) => artifact.target));
  const ledger = await loadManagedHashLedger(rootDir);
  for (const dir of CURSOR_OWNED_DIRS) {
    let names: string[];
    try {
      names = await readdir(path.join(rootDir, dir));
    } catch {
      continue;
    }
    for (const name of names) {
      const rel = `${dir}/${name}`;
      if (!kit.has(rel) && !(rel in ledger.hashes)) return true;
    }
  }
  return false;
}

/**
 * A `.cursor/` directory alone is not a Cursor signal: `agent-kit install`
 * creates it in every repository. It counts only when it predates the kit
 * (no `.cursor/agent-kit.json` manifest yet) or holds a rule or command the
 * kit did not write. Otherwise a Cursor-only file must be present, or the
 * result falls through to the other IDEs / unknown.
 */
export async function detectIde(rootDir: string): Promise<IdeDetection> {
  const [hasCursorDir, hasKitManifest, hasCursorFile, hasVSCode, hasWindsurf] = await Promise.all([
    fileExists(path.join(rootDir, ".cursor")),
    fileExists(path.join(rootDir, MANIFEST_RELATIVE_PATH)),
    anyExists(rootDir, CURSOR_SIGNAL_PATHS),
    fileExists(path.join(rootDir, ".vscode")),
    fileExists(path.join(rootDir, ".windsurfrules")),
  ]);

  const cursorOwned =
    hasCursorFile || (hasCursorDir && (!hasKitManifest || (await hasUserCursorFiles(rootDir))));
  if (cursorOwned) return { ide: "cursor", plan: "cursor-pro" };
  if (hasVSCode) return { ide: "vscode", plan: "vscode-pro" };
  if (hasWindsurf) return { ide: "windsurf", plan: "windsurf" };
  return { ide: "unknown", plan: "default" };
}
