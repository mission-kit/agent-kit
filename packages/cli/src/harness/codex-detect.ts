/**
 * What shows that Codex is in use, whether the kit's files for it are here, and whether this
 * person approved the kit's hooks. Read-only; `codex` is never run.
 */
import { realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { CODEX_HOOK_MARKERS, CODEX_HOOKS_REL } from "../generator/codex-hooks.js";
import {
  CODEX_ADAPTER_MARKER,
  CODEX_SKILLS_DIR_REL,
  codexSkillRel,
} from "../generator/codex-skill-adapters.js";
import { resolveBinOnPath } from "../readiness/env-checks.js";
import { stripKitSettings } from "./claude-remove.js";
import { folderEntries } from "./pointer-harness.js";
import type { HarnessDetection, HarnessDetectOptions } from "./types.js";

const CODEX_DIR = ".codex";

const text = (file: string) => readFile(file, "utf8").catch(() => "");

/** The hooks file holds something besides the kit's hooks. */
function hasOwnHooks(raw: string): boolean {
  try {
    const hooks: unknown = JSON.parse(raw);
    if (typeof hooks !== "object" || hooks === null) return true;
    const own = stripKitSettings(hooks as Record<string, unknown>, null, CODEX_HOOK_MARKERS);
    return own === null || Object.keys(own).length > 0;
  } catch {
    return true;
  }
}

/** `codex` on PATH, or null. */
export async function codexOnPath(options: HarnessDetectOptions = {}): Promise<string | null> {
  return resolveBinOnPath(
    "codex",
    options.env ?? process.env,
    options.platform ?? process.platform,
  ).catch(() => null);
}

/**
 * Project evidence first (it travels with the repository), then `codex` on PATH. A skill in
 * `.agents/skills/` is no evidence: several coding agents read that folder.
 */
export async function detectCodex(
  rootDir: string,
  options: HarnessDetectOptions,
): Promise<HarnessDetection | null> {
  for (const name of await folderEntries(rootDir, CODEX_DIR)) {
    const rel = `${CODEX_DIR}/${name}`;
    if (rel !== CODEX_HOOKS_REL || hasOwnHooks(await text(path.join(rootDir, rel)))) {
      return { source: `found ${rel}` };
    }
  }
  return (await codexOnPath(options)) ? { source: "`codex` is on PATH" } : null;
}

/** A skill pointer or a hook of the kit is here. */
export async function hasCodexKitFiles(rootDir: string): Promise<boolean> {
  const hooks = await text(path.join(rootDir, CODEX_HOOKS_REL));
  if (CODEX_HOOK_MARKERS.some((marker) => hooks.includes(marker))) return true;
  for (const name of await folderEntries(rootDir, CODEX_SKILLS_DIR_REL)) {
    const skill = await text(path.join(rootDir, codexSkillRel(name)));
    if (skill.includes(CODEX_ADAPTER_MARKER)) return true;
  }
  return false;
}

export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME
    ? path.resolve(env.CODEX_HOME)
    : path.join(env.HOME || homedir(), CODEX_DIR);
}

/**
 * Whether Codex has a recorded approval for hooks of this repository: it keeps one
 * `[hooks.state."<hooks file>:<event>:<n>:<n>"]` table per approved hook in `config.toml`
 * (Codex 0.179.0). `unknown` in a linked worktree, where Codex can read the hooks file of the
 * main checkout. An approval covers the exact hook it was given for; whether that changed
 * since is not checked here (Codex then asks again).
 */
export async function readCodexHookApproval(
  rootDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<"approved" | "undecided" | "unknown"> {
  const root = path.resolve(rootDir);
  const git = await stat(path.join(root, ".git")).catch(() => null);
  if (git?.isFile()) return "unknown";
  const config = await text(path.join(codexHome(env), "config.toml"));
  let real = root;
  try {
    real = realpathSync(root);
  } catch {
    // The resolved path is all there is.
  }
  const approved = [root, real].some((dir) =>
    config.includes(`${path.join(dir, CODEX_HOOKS_REL)}:session_start:`),
  );
  return approved ? "approved" : "undecided";
}
