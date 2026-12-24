/**
 * What the kit needs to know about one coding agent. `install`, `update` and `doctor` go
 * through `registry.ts` for the files of a harness.
 *
 * The kit core (`KIT_DIR`, `AGENTS.md` and, in 6.x, `CLAUDE.md` with the kit-load command
 * `.claude/commands/agent-kit.md`) is not a harness: every install writes it. A flag that
 * belongs to one harness only (`--claude-statusline`, `--remove-claude-commit-section`)
 * stays in the command that defines it.
 */
import type { MergeAllowGate } from "../generator/claude-session-start-hook.js";

/** Also the flag names: `--<id>` / `--no-<id>`. In registry order. */
export const HARNESS_IDS = ["claude", "qwen"] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

export interface HarnessDetectOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Protected globs of the installed manifest (`resolveProtectedGlobs`). */
  protectedGlobs?: readonly string[];
}

export interface HarnessDetection {
  /** What showed that the harness is in use, as the notice names it. */
  source: string;
}

/** Why a run without a flag for the harness leaves its files alone. */
export interface HarnessRefusal {
  /** Ends the sentence "<name> detected (<source>), but ...". */
  reason: string;
  /** The refusal is a problem to fix, not a choice the user made. */
  warn: boolean;
}

/** Another tool that reads the files of a harness and has none of its own. */
export interface HarnessReader {
  displayName: string;
  /** What showed that the tool is in use, or null. Read-only. */
  detect(options: HarnessDetectOptions): Promise<string | null>;
  /** Follows "which <name> reads", for example a condition. */
  note?: string;
}

/** One row of the install preview. */
export interface HarnessPlan {
  /** Folder the row is about, for example `.claude/`. */
  where: string;
  writes: string[];
}

export interface HarnessContext {
  rootDir: string;
  /** Protected globs of the installed manifest (`resolveProtectedGlobs`). */
  protectedGlobs?: readonly string[];
  /** Asks before permission rows land that need a guard hook no CLI can run. */
  mergeAllowGate?: MergeAllowGate;
}

export interface HarnessWriteResult {
  /** Repository files the harness owns after this write, in write order. */
  files: Array<{
    path: string;
    status: "applied" | "skipped-customized" | "unavailable";
  }>;
  /** Files not written because a symlink takes them outside the project: the install fails. */
  skippedSymlink: string[];
  /** What the user has to do by hand, when a file could not be merged. */
  manualSteps?: string;
  /** Merge allow rows in place while no CLI resolves for the guard hook. */
  mergeAllowWithoutCli?: string[];
}

export interface HarnessRefreshResult {
  /** Repository files this run created or changed. */
  written: string[];
  /** Stops the update: the manifest is not stamped. */
  failure?: string;
  /** Lines to print after everything else. */
  closing?: string[];
}

export interface HarnessAdvisory {
  text: string;
  /** Goes before every other advisory: `doctor` prints only the first five. */
  lead?: boolean;
}

export interface HarnessRemoveResult {
  /** Files deleted or changed. */
  removed: string[];
  /** Files left as they are because the user changed them, or a symlink leaves the project. */
  kept: string[];
}

export interface Harness {
  id: HarnessId;
  displayName: string;
  /** Repository paths the kit writes for this harness; a trailing `/` covers a folder. */
  owns: readonly string[];
  /**
   * The kit had no files for this harness before the manifest recorded a list. `update` on a
   * manifest without the list then only names it, so that run writes what it always wrote.
   */
  sinceHarnessList?: boolean;
  /** Read-only. Null when nothing shows that the harness is in use. */
  detect(rootDir: string, options: HarnessDetectOptions): Promise<HarnessDetection | null>;
  /** Read-only. Never asked for a harness a flag selects: `write` reports the problem then. */
  refusal(rootDir: string, options: HarnessDetectOptions): Promise<HarnessRefusal | undefined>;
  /** Read-only: files the kit wrote for this harness are in the repository. */
  hasFiles(rootDir: string): Promise<boolean>;
  /** Tools for which `install` writes this harness when only they are detected. */
  readers?: readonly HarnessReader[];
  /** Read-only: what `write` would do, for the install preview. */
  plan(rootDir: string): Promise<HarnessPlan>;
  /** `install`, for a selected harness. */
  write(context: HarnessContext): Promise<HarnessWriteResult>;
  /** `update`: writes when `selected`, else only reports drift. */
  refresh(context: HarnessContext & { selected: boolean }): Promise<HarnessRefreshResult>;
  /** `doctor`: read-only advisories, empty when the harness is healthy or absent. */
  report(rootDir: string): Promise<HarnessAdvisory[]>;
  /**
   * Take back what `write` and `refresh` wrote, and nothing the user changed. `keep` holds
   * paths another harness still uses (same form as `owns`). No command calls it yet.
   */
  remove(rootDir: string, keep: readonly string[]): Promise<HarnessRemoveResult>;
}

/** True when `rel` is covered by `paths` (`owns` or `keep` form). */
export function coversPath(paths: readonly string[], rel: string): boolean {
  return paths.some((entry) => (entry.endsWith("/") ? rel.startsWith(entry) : rel === entry));
}
