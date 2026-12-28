import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { KIT_DIR, KIT_PATHS } from "../../../../dashboard/lib/kit-paths.mjs";
import { readKitEnv } from "./kit-env.js";

/**
 * Kit paths for the CLI. The table itself is `dashboard/lib/kit-paths.mjs`, plain `.mjs` so
 * the dashboard and the repository scripts read the same one (its header says how each
 * consumer gets it). CLI code imports from here, never a folder literal:
 * `scripts/check-kit-paths.mjs` fails on a new one.
 */
export {
  KIT_DIR,
  KIT_PATHS,
  KIT_SOURCE_DIR,
  KIT_SOURCE_PATHS,
  kitLayout,
  NEXT_LAYOUT_MANIFEST_REL,
  NEXT_ROOT,
  OLD_ROOT,
} from "../../../../dashboard/lib/kit-paths.mjs";

/** Active handoff file (inventory SoT with plan-index). */
export const HANDOFF_REL = KIT_PATHS.contract.handoff;

/**
 * Skill directories that hold `<name>/SKILL.md` folders, in discovery order: kit core skills,
 * project-owned domain skills, and registry skills installed with `agent-kit add`
 * (`skillTargetDir` puts every non-core registry skill under `community`). Read by
 * `agent-kit paths` so a host adapter (the pi extension) never names these paths itself.
 */
export const SKILL_DIRS_REL = [
  KIT_PATHS.kit.skillsCore,
  KIT_PATHS.kit.skillsDomain,
  KIT_PATHS.kit.skillsCommunity,
] as const;

/**
 * Runner state root (ADR 2026-10-08 mission-control-embeddable-contract,
 * Amend 2): where the headless runner keeps the files it owns, `loop-logs/`
 * and `loop.stop`.
 * `.cursor` stays the default; `AGENT_KIT_STATE_ROOT=.agent-kit` moves them
 * for hosts that do not want runner output under `.cursor/`. Only these two
 * values are accepted (no arbitrary paths). The agent contract files (plans,
 * HANDOFF, commands, memory, context) stay under `.cursor/` either way: the
 * prompts and slash adapters name that path literally, and moving them is the
 * separate worktree-safe-state work.
 */
export const STATE_ROOT_ENV = "AGENT_KIT_STATE_ROOT";
export const STATE_ROOT_DIRS = [KIT_DIR, ".agent-kit"] as const;
export type StateRootDir = (typeof STATE_ROOT_DIRS)[number];

export interface RunnerStatePaths {
  stateDir: StateRootDir;
  loopLogsDir: string;
  stopFile: string;
  /** Set when the env asked for an unsupported value (the default was used). */
  invalid?: string;
}

/** Validated runner state dir from the environment (default: the kit folder). */
export function resolveStateDir(env: NodeJS.ProcessEnv = process.env): {
  stateDir: StateRootDir;
  invalid?: string;
} {
  const raw = (readKitEnv("STATE_ROOT", env) ?? "").trim().replace(/\/+$/, "");
  if (!raw) return { stateDir: KIT_DIR };
  if ((STATE_ROOT_DIRS as readonly string[]).includes(raw))
    return { stateDir: raw as StateRootDir };
  return { stateDir: KIT_DIR, invalid: raw };
}

/** Absolute runner paths under `root` for the resolved state dir. */
export function runnerStatePaths(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): RunnerStatePaths {
  const { stateDir, invalid } = resolveStateDir(env);
  const own = stateDir === KIT_DIR;
  return {
    stateDir,
    loopLogsDir: path.join(root, own ? KIT_PATHS.local.loopLogs : `${stateDir}/loop-logs`),
    stopFile: path.join(root, own ? KIT_PATHS.local.loopStop : `${stateDir}/loop.stop`),
    ...(invalid !== undefined ? { invalid } : {}),
  };
}

/**
 * Make the loop-logs dir and drop a `.gitignore` of `*` inside it, for every
 * state dir: a consumer repository's own `.gitignore` may not list
 * `.cursor/loop-logs/` (an install that predates the pattern, or a hand-edited
 * file), and an untracked log would make the next Countdown fire refuse a
 * dirty tree or be swept into a commit by `/git-staging`. The file ignores
 * itself too, so creating it never dirties the tree.
 */
export async function ensureLoopLogsDir(paths: RunnerStatePaths): Promise<void> {
  await mkdir(paths.loopLogsDir, { recursive: true });
  const ignore = path.join(paths.loopLogsDir, ".gitignore");
  try {
    await writeFile(ignore, "*\n", { flag: "wx" });
  } catch {
    // Already there (or unwritable: the logs still work).
  }
}
