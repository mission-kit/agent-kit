import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { qwenHome } from "../harness/qwen-user-state.js";
import { readJson } from "../utils/fs.js";
import { resolveBinOnPath } from "./env-checks.js";

const execFileAsync = promisify(execFile);

/**
 * Harnesses whose shell tool passes EDITOR on and sets no GIT_EDITOR, as far as their
 * installed files show (2026-12-24). Claude Code is not here: 2.1.353 gives its Bash tool
 * GIT_EDITOR=true by itself (measured), so git opens no editor there.
 */
const HARNESS_BINS = [
  { bin: "cursor-agent", name: "Cursor CLI" },
  { bin: "grok", name: "Grok Build" },
  { bin: "qwen", name: "Qwen Code" },
] as const;

/** Editors that return at once. An empty value makes git fail, which is not a hang either. */
const RETURNS_AT_ONCE = /^(|:|(\S*\/)?true)$/;

export interface GitEditorReport {
  /** Where the editor is set, never its value. */
  source: "core.editor" | "VISUAL" | "EDITOR";
  harnesses: Array<{ bin: string; name: string }>;
}

async function coreEditor(cwd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  return execFileAsync("git", ["config", "--get", "core.editor"], { cwd, env }).then(
    ({ stdout }) => stdout.trim(),
    () => undefined,
  );
}

async function qwenSetsGitEditor(rootDir: string): Promise<boolean> {
  for (const file of [
    path.join(rootDir, ".qwen", "settings.json"),
    path.join(qwenHome(), "settings.json"),
  ]) {
    const settings = await readJson<{ env?: Record<string, unknown> }>(file).catch(() => null);
    if (settings?.env?.GIT_EDITOR) return true;
  }
  return false;
}

/** Undefined when git would open no editor in an agent shell started from here. Read-only. */
export async function assessGitEditor(
  rootDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<GitEditorReport | undefined> {
  if (env.GIT_EDITOR !== undefined || env.CI) return undefined;
  // The order git uses: the first one set is the editor it starts.
  const candidates = [
    ["core.editor", await coreEditor(rootDir, env)],
    ["VISUAL", env.VISUAL],
    ["EDITOR", env.EDITOR],
  ] as const;
  const editor = candidates.find(([, value]) => value !== undefined);
  if (!editor || RETURNS_AT_ONCE.test(editor[1]?.trim() ?? "")) return undefined;
  const harnesses: GitEditorReport["harnesses"] = [];
  for (const { bin, name } of HARNESS_BINS) {
    if (!(await resolveBinOnPath(bin, env, platform))) continue;
    if (bin === "qwen" && (await qwenSetsGitEditor(rootDir))) continue;
    harnesses.push({ bin, name });
  }
  return harnesses.length > 0 ? { source: editor[0], harnesses } : undefined;
}

/** The doctor line; empty when nothing can hang. */
export function gitEditorAdvisoryLines(report: GitEditorReport | undefined): string[] {
  if (!report) return [];
  const source = report.source === "core.editor" ? "git's core.editor" : report.source;
  const names = report.harnesses.map(({ name }) => name).join(", ");
  const starts = report.harnesses.map(({ bin }) => `\`GIT_EDITOR=true ${bin}\``).join(", ");
  return [
    `git editor: hint (${source} is set and GIT_EDITOR is not, so a git command in an agent shell can wait on an editor nobody sees: ${names}). Start the agent with ${starts}`,
  ];
}
