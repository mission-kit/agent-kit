/**
 * Where this CLI is found under its two binary names, `missionkit` and `agent-kit` (6.x
 * ships both; 7.0 removes the second). The npm package `@dadado/agent-kit-cli` installs
 * both names for one script; the package `missionkit` installs only the first, a wrapper
 * that runs the same script with the same arguments.
 *
 * Every step tries `missionkit`, then `agent-kit`. Another program could be called
 * `missionkit`: chosen for the hooks, it would leave the guard off without a message. So
 * that name counts only when the file names this CLI (`namesThisCli`). A version-manager
 * shim names no package, so it counts last, when there is no `agent-kit`.
 *
 * `.cursor/hooks/agent/resolve-agent-kit.sh` has the same rules for the hooks;
 * `hook-cli.test.ts` runs both over the same cases.
 */
import { constants } from "node:fs";
import { access, open, stat } from "node:fs/promises";
import path from "node:path";
import { findOnPath } from "../utils/find-on-path.js";
import { readKitEnv } from "../utils/kit-env.js";
import { type CliBinName, withoutNpxCachePath } from "./npx-run.js";

/** Binary names of this CLI, in lookup order. */
export const KIT_BIN_NAMES: readonly CliBinName[] = ["missionkit", "agent-kit"];

/**
 * Text in the first lines of a `missionkit` that is this CLI: the build banner
 * (`tsup.config.ts`), the wrapper's `require`, or the target of an npm or pnpm shim.
 */
const THIS_CLI_RE = /agent-kit-cli|missionkit[\\/]bin\.js|packages[\\/]cli[\\/]dist[\\/]index\.js/;
const VERSION_MANAGER_SHIM_RE = /[\\/](?:shims|\.volta[\\/]bin)[\\/]missionkit(?:\.\w+)?$/;
const HEAD_LINES = 20;
const HEAD_BYTES = 64 * 1024;

/** A regular file the shell can execute; on Windows, where X_OK says nothing, any file. */
export async function isRunnableFile(
  file: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    await access(file, platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function namesThisCli(file: string): Promise<boolean> {
  try {
    const handle = await open(file, "r");
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
      const head = buffer.toString("latin1", 0, bytesRead).split("\n", HEAD_LINES).join("\n");
      return THIS_CLI_RE.test(head);
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

/** The CLI on PATH, or null. npx's cache does not count: the hooks run after npx has exited. */
export async function findKitCliOnPath(
  lookup: (bin: CliBinName) => Promise<string | null> = (bin) =>
    findOnPath(bin, { env: withoutNpxCachePath() }),
): Promise<string | null> {
  const missionkit = await lookup("missionkit");
  if (missionkit && (await namesThisCli(missionkit))) return missionkit;
  const agentKit = await lookup("agent-kit");
  if (agentKit) return agentKit;
  return missionkit && VERSION_MANAGER_SHIM_RE.test(missionkit) ? missionkit : null;
}

/**
 * The CLI the environment names for the hooks: `MISSIONKIT_HOOK_BIN`, then
 * `AGENT_KIT_HOOK_BIN`. An empty value names none, and an empty new name also turns the old
 * one off.
 */
export function hookBinFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return readKitEnv("HOOK_BIN", env) || undefined;
}

export interface HookCli {
  /** The file found: a binary, or the factory's `dist/index.js`. */
  file: string;
  /** How to run it. */
  argv: string[];
}

/** The hook steps before PATH: `hookBinFromEnv`, `node_modules/.bin`, `packages/cli/dist`. */
export async function resolveProjectHookCli(
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<HookCli | null> {
  const root = path.resolve(projectRoot);
  const hookBin = hookBinFromEnv(env);
  if (hookBin && (await isRunnableFile(hookBin))) return { file: hookBin, argv: [hookBin] };
  for (const name of KIT_BIN_NAMES) {
    const file = path.join(root, "node_modules", ".bin", name);
    if (!(await isRunnableFile(file))) continue;
    if (name === "agent-kit" || (await namesThisCli(file))) return { file, argv: [file] };
  }
  const dist = path.join(root, "packages", "cli", "dist", "index.js");
  // Run by node, so it needs no execute bit.
  const isFile = await stat(dist).then(
    (s) => s.isFile(),
    () => false,
  );
  return isFile ? { file: dist, argv: [process.execPath, dist] } : null;
}

/** The CLI the installed hooks run in `projectRoot`, or null when they find none. */
export async function resolveHookCli(projectRoot: string): Promise<HookCli | null> {
  const local = await resolveProjectHookCli(projectRoot);
  if (local) return local;
  const file = await findKitCliOnPath();
  return file ? { file, argv: [file] } : null;
}
