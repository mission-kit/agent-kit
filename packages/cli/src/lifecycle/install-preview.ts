/**
 * What `install` is about to write, computed before any write: kit files by
 * area (from the same managed-pair enumeration the apply uses) and the root
 * files it creates or updates. Read-only.
 */
import { access } from "node:fs/promises";
import path from "node:path";
import type { HarnessPlan } from "../harness/types.js";
import { KIT_DIR, KIT_PATHS } from "../utils/kit-paths.js";
import type { ApplyStats } from "./apply.js";

export interface InstallPreviewEntry {
  /** Project-relative path; directories end with `/`. */
  path: string;
  /** `create` when missing today, `update` when present (written only if it differs). */
  state: "create" | "update";
  /** Files under a directory entry. */
  files?: number;
}

export interface InstallPreview {
  projectRoot: string;
  /** Kit files under `.cursor/`, by area, largest first. */
  cursorAreas: Array<{ area: string; count: number }>;
  cursorTotal: number;
  /** Root files and folders outside `.cursor/`. */
  root: InstallPreviewEntry[];
  /** `git init` runs first: the folder is new and empty. */
  gitInit: boolean;
  /** Packs and skills chosen from what is in the repository. */
  additions: Array<{ kind: string; id: string; because: string }>;
  /** Writes into the folders of the coding agents, one row per folder. */
  harnesses: HarnessPlan[];
}

export interface BuildInstallPreviewInput {
  projectRoot: string;
  /** Project-relative (posix) targets of the kit files the apply will copy. */
  targets: readonly string[];
  /** Packs and skills chosen from what is in the repository; their files are in `targets`. */
  additions?: InstallPreview["additions"];
  /** What each selected harness writes (`Harness.plan`). */
  harnesses?: readonly HarnessPlan[];
  /** `--claude-statusline`: the kit statusLine goes into `.claude/settings.json` too. */
  claudeStatusline?: boolean;
  /** Detected IDE before the install: `vscode` adds the VS Code files personalization writes. */
  ide?: string;
  existsImpl?: (absolutePath: string) => Promise<boolean>;
}

/** Files personalization and safe fixes add next to the kit files when missing (or merge into). */
const CREATE_IF_MISSING = ["AGENTS.md", "CLAUDE.md"] as const;
const MERGED = [".gitignore"] as const;
const CLAUDE_DIR = ".claude/";
const CLAUDE_KIT_LOAD = ".claude/commands/agent-kit.md";
/** Written by the VS Code generator when missing (existing files are left alone). */
const VSCODE_FILES = [
  ".github/copilot-instructions.md",
  ".vscode/settings.json",
  ".vscode/security-review.agent.md",
] as const;

async function defaultExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** Area of a `.cursor/...` target: its second segment (`hooks.json` counts as hooks). */
export function cursorArea(target: string): string {
  const rest = target.slice(KIT_DIR.length + 1);
  const first = rest.split("/")[0] ?? rest;
  if (!rest.includes("/")) return target === KIT_PATHS.kit.hooksConfig ? "hooks" : "other";
  return first;
}

export async function buildInstallPreview(
  input: BuildInstallPreviewInput,
): Promise<InstallPreview> {
  const exists = input.existsImpl ?? defaultExists;
  const has = (rel: string) => exists(path.join(input.projectRoot, rel)).catch(() => false);
  const unique = [...new Set(input.targets)];

  const areas = new Map<string, number>();
  const rootDirs = new Map<string, number>();
  const rootFiles: string[] = [];
  for (const target of unique) {
    if (target.startsWith(`${KIT_DIR}/`)) {
      const area = cursorArea(target);
      areas.set(area, (areas.get(area) ?? 0) + 1);
    } else if (target.includes("/")) {
      const dir = `${target.split("/")[0]}/`;
      rootDirs.set(dir, (rootDirs.get(dir) ?? 0) + 1);
    } else {
      rootFiles.push(target);
    }
  }

  const root: InstallPreviewEntry[] = [];
  for (const file of [...CREATE_IF_MISSING, ...rootFiles]) {
    const present = await has(file);
    if (present && (CREATE_IF_MISSING as readonly string[]).includes(file)) continue;
    root.push({ path: file, state: present ? "update" : "create" });
  }
  for (const file of MERGED) {
    root.push({ path: file, state: (await has(file)) ? "update" : "create" });
  }
  for (const [dir, files] of rootDirs) {
    root.push({ path: dir, state: (await has(dir)) ? "update" : "create", files });
  }
  if (input.ide === "vscode") {
    for (const file of VSCODE_FILES) {
      if (!(await has(file))) root.push({ path: file, state: "create" });
    }
  }

  // Kit-load comes with every install, the statusLine from its own flag; both share the
  // `.claude/` row with the Claude Code harness.
  const rows: HarnessPlan[] = [];
  if (!(await has(CLAUDE_KIT_LOAD))) {
    rows.push({ where: CLAUDE_DIR, writes: [`${CLAUDE_KIT_LOAD} (create)`] });
  }
  rows.push(...(input.harnesses ?? []));
  if (input.claudeStatusline) {
    rows.push({
      where: CLAUDE_DIR,
      writes: [".claude/settings.json statusLine (unless a settings level already sets one)"],
    });
  }
  const byFolder = new Map<string, string[]>();
  for (const { where, writes } of rows) {
    byFolder.set(where, [...(byFolder.get(where) ?? []), ...writes]);
  }
  const harnesses = [...byFolder].map(([where, writes]) => ({ where, writes }));

  const cursorAreas = [...areas]
    .filter(([, count]) => count > 0)
    .map(([area, count]) => ({ area, count }))
    .sort((a, b) => b.count - a.count || a.area.localeCompare(b.area));
  const cursorTotal = cursorAreas.reduce((n, a) => n + a.count, 0);
  const additions = input.additions ?? [];
  return {
    projectRoot: input.projectRoot,
    cursorAreas,
    cursorTotal,
    root,
    gitInit: false,
    additions,
    harnesses,
  };
}

function rootLabel(entry: InstallPreviewEntry): string {
  const files =
    entry.files === undefined ? "" : `${entry.files} file${entry.files === 1 ? "" : "s"}, `;
  return `${entry.path} (${files}${entry.state})`;
}

/** Short preview: one line per surface, never one line per file. */
export function formatInstallPreview(preview: InstallPreview): string[] {
  const areas = preview.cursorAreas.map((a) => `${a.count} ${a.area}`).join(", ");
  const lines = [
    `Agent Kit will write into ${preview.projectRoot}:`,
    ...(preview.gitInit
      ? ["  first     git init (this folder is empty and not in a Git repository)"]
      : []),
    `  ${KIT_DIR}/  ${preview.cursorTotal} kit files (${areas}), plus ${KIT_PATHS.contract.manifest}, project context and readiness snapshot`,
  ];
  if (preview.root.length > 0) lines.push(`  root      ${preview.root.map(rootLabel).join(", ")}`);
  if (preview.additions.length > 0) {
    const list = preview.additions.map((a) => `${a.kind} ${a.id} (found ${a.because})`);
    lines.push(`  added     ${list.join(", ")}`);
  }
  for (const { where, writes } of preview.harnesses) {
    if (writes.length > 0) lines.push(`  ${where.padEnd(8)}  ${writes.join("; ")}`);
  }
  lines.push("  Files you changed are kept; protected paths are skipped.");
  return lines;
}

/** One-line count of what the apply wrote, by area (the full list stays behind --verbose). */
export function summarizeWrites(stats: Pick<ApplyStats, "written" | "unchanged">): string {
  const areas = new Map<string, number>();
  for (const target of stats.written) {
    const key = target.startsWith(`${KIT_DIR}/`) ? cursorArea(target) : `${target.split("/")[0]}`;
    areas.set(key, (areas.get(key) ?? 0) + 1);
  }
  const parts = [...areas]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([area, count]) => `${count} ${area}`);
  const wrote = `Wrote ${stats.written.length} file(s)${parts.length > 0 ? ` (${parts.join(", ")})` : ""}`;
  return stats.unchanged.length > 0 ? `${wrote}; ${stats.unchanged.length} unchanged` : wrote;
}
