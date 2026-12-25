/**
 * Session load row of `agent-kit doctor`: about how many tokens the SessionStart
 * context and the listed skills add to every request (ADR
 * 2026-12-20_usage-efficiency-hints-surfaces, point 5).
 *
 * Reads local files only: the kit's own SessionStart text, `name` and `description` of
 * SKILL.md files, and the plugin keys of the Claude Code settings. It never reads
 * transcripts or usage history. Tokens are bytes / 4, not a host count.
 */

import { open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { buildSessionStartAdditionalContext } from "../hooks/session-start.js";
import { usageHintsEnabled } from "../usage/session-hours.js";
import { readJson } from "../utils/fs.js";
import { SKILL_DIRS_REL } from "../utils/kit-paths.js";
import { check, homeRelative, type InstallHealthCheck } from "./install-health.js";

export const SESSION_LOAD_WARN_TOKENS = 15_000;

const SKILL_PREFIX_BYTES = 16 * 1024;
const TOP_SKILLS = 3;
/** Claude Code cuts a longer description in its skill listing (same page as below). */
const DESCRIPTION_MAX_CHARS = 1_536;

export interface SkillLoad {
  /** Listed name; `plugin:skill` for a plugin skill. */
  name: string;
  tokens: number;
  dir: string;
  plugin: string | null;
}

interface SkillRoot {
  dir: string;
  /** Folder levels between `dir` and SKILL.md. */
  depth: number;
  plugin: string | null;
}

const approxTokens = (text: string): number => Math.round(Buffer.byteLength(text, "utf8") / 4);

/** A top-level frontmatter value: plain, quoted, or a block over indented lines. */
function frontmatterValue(lines: string[], key: string): string {
  const start = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (start === -1) return "";
  const first = (lines[start] ?? "").slice(key.length + 1).trim();
  const parts = /^[|>][-+\d]*(\s+#.*)?$/.test(first) ? [] : [first];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && !/^\s/.test(line)) break;
    parts.push(line.trim());
  }
  const value = parts.join(" ").trim();
  return /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value;
}

/** What a host lists for one SKILL.md; null when it has no frontmatter or is not listed. */
export function parseSkillListing(
  raw: string,
  dirName: string,
): { name: string; description: string } | null {
  const frontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(raw)?.[1];
  if (frontmatter === undefined) return null;
  const lines = frontmatter.split(/\r?\n/);
  // Documented: with this field the description is not in the context
  // (https://code.claude.com/docs/en/skills, invocation table, read 2026-12-24).
  if (/^true\b/i.test(frontmatterValue(lines, "disable-model-invocation"))) return null;
  return {
    name: frontmatterValue(lines, "name") || dirName,
    description: frontmatterValue(lines, "description").slice(0, DESCRIPTION_MAX_CHARS),
  };
}

async function readPrefix(file: string): Promise<string> {
  const handle = await open(file, "r");
  try {
    const { buffer, bytesRead } = await handle.read({ buffer: Buffer.alloc(SKILL_PREFIX_BYTES) });
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** Add the skills under `root`; `seen` holds real paths, so a linked skill counts once. */
async function collectSkills(
  root: SkillRoot,
  seen: Set<string>,
  skills: SkillLoad[],
): Promise<void> {
  // Hidden folders hold deleted skills (`.trash`), not listed ones.
  const names = (await readdir(root.dir).catch(() => [])).filter((name) => !name.startsWith("."));
  for (const dirName of names.sort()) {
    const dir = path.join(root.dir, dirName);
    const file = path.join(dir, "SKILL.md");
    const real = await realpath(file).catch(() => null);
    if (!real) {
      if (root.depth > 1) {
        await collectSkills({ ...root, dir, depth: root.depth - 1 }, seen, skills);
      }
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    const listing = parseSkillListing(await readPrefix(real).catch(() => ""), dirName);
    if (!listing) continue;
    const name = root.plugin ? `${root.plugin}:${listing.name}` : listing.name;
    const tokens = approxTokens(`${name}: ${listing.description}`);
    skills.push({ name, tokens, dir, plugin: root.plugin });
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/** Skill folders of the enabled plugins, at the path Claude Code recorded on install. */
async function pluginSkillRoots(cwd: string, homeDir: string): Promise<SkillRoot[]> {
  const enabled: Record<string, unknown> = {};
  // Later files win, as in Claude Code. Only the `enabledPlugins` key is used.
  for (const file of [
    path.join(homeDir, ".claude", "settings.json"),
    path.join(cwd, ".claude", "settings.json"),
    path.join(cwd, ".claude", "settings.local.json"),
  ]) {
    const settings = await readJson<unknown>(file).catch(() => null);
    Object.assign(enabled, asRecord(asRecord(settings).enabledPlugins));
  }
  const record = await readJson<unknown>(
    path.join(homeDir, ".claude", "plugins", "installed_plugins.json"),
  ).catch(() => null);
  const installed = asRecord(asRecord(record).plugins);
  const roots: SkillRoot[] = [];
  for (const [id, on] of Object.entries(enabled)) {
    const entries = installed[id];
    if (on !== true || !Array.isArray(entries)) continue;
    const installs = entries.map(asRecord);
    // A project install names its project; one made for another project is not used here.
    const install =
      installs.find((entry) => entry.projectPath === cwd) ??
      installs.find((entry) => entry.projectPath === undefined);
    if (typeof install?.installPath !== "string") continue;
    const plugin = id.replace(/@[^@]*$/, "");
    roots.push({ dir: path.join(install.installPath, "skills"), depth: 1, plugin });
  }
  return roots;
}

/** Listed skills of this project and user, largest first. */
export async function listSkillLoad(cwd: string, homeDir: string): Promise<SkillLoad[]> {
  const roots: SkillRoot[] = [
    { dir: path.join(cwd, ".claude", "skills"), depth: 1, plugin: null },
    // Depth 3 covers `synced/<account>/<skill>`.
    { dir: path.join(homeDir, ".claude", "skills"), depth: 3, plugin: null },
    ...SKILL_DIRS_REL.map((rel) => ({ dir: path.join(cwd, rel), depth: 1, plugin: null })),
    ...(await pluginSkillRoots(cwd, homeDir)),
  ];
  const seen = new Set<string>();
  const skills: SkillLoad[] = [];
  for (const root of roots) await collectSkills(root, seen, skills);
  return skills.sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
}

function offCommand(skill: SkillLoad, cwd: string, homeDir: string): string {
  if (skill.plugin) {
    return `largest skill is ${skill.name}: \`claude plugin disable ${skill.plugin}\` turns its plugin off; \`claude plugin details ${skill.plugin}\` shows Claude Code's own projected cost`;
  }
  const rel = path.relative(cwd, skill.dir);
  const where =
    rel.startsWith("..") || path.isAbsolute(rel) ? homeRelative(skill.dir, homeDir) : rel;
  return `largest skill is ${skill.name}: move ${where} out of the skills folder to stop listing it`;
}

export function assessSessionLoad(input: {
  sessionStartTokens: number;
  /** Largest first. */
  skills: SkillLoad[];
  /** `usageHints` is not `false`. */
  hints: boolean;
  cwd: string;
  homeDir: string;
}): InstallHealthCheck {
  const n = (tokens: number) => `~${tokens.toLocaleString("en-US")}`;
  const skillTokens = input.skills.reduce((sum, skill) => sum + skill.tokens, 0);
  const total = input.sessionStartTokens + skillTokens;
  const top = input.skills.slice(0, TOP_SKILLS).map((skill) => `${skill.name} ${n(skill.tokens)}`);
  const detail = `${n(total)} tokens per request: SessionStart ${n(input.sessionStartTokens)}, skills ${n(skillTokens)}${top.length > 0 ? ` (top: ${top.join(", ")})` : ""}`;
  if (total < SESSION_LOAD_WARN_TOKENS) return check("session-load", "ok", detail);
  const largest = input.skills[0];
  const fix = input.hints && largest ? offCommand(largest, input.cwd, input.homeDir) : null;
  return check("session-load", "warning", detail, fix);
}

/** Measure and assess. Read-only, never throws. */
export async function runSessionLoadCheck(
  cwd: string,
  homeDir: string,
): Promise<InstallHealthCheck> {
  try {
    const { additional_context } = await buildSessionStartAdditionalContext(
      cwd,
      {},
      { filesOnly: true },
    );
    return assessSessionLoad({
      sessionStartTokens: approxTokens(additional_context),
      skills: await listSkillLoad(cwd, homeDir),
      hints: usageHintsEnabled(cwd),
      cwd,
      homeDir,
    });
  } catch {
    return check("session-load", "info", "Could not read the session files; not estimated");
  }
}
