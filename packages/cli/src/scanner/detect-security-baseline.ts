/**
 * Which package ecosystems a repository has, whether a tool keeps them up to date, and whether
 * it says how to report a vulnerability (ADR 2026-12-24_consumer-security-baseline). Reads the
 * working tree only: whether alerts or private reporting are on is a setting of the forge.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { PackageEcosystem, SecurityBaselineDetection } from "../types.js";
import { fileExists } from "../utils/fs.js";

/** Paths of docs.github.com, Dependabot options reference. */
const DEPENDABOT_FILES = [".github/dependabot.yml", ".github/dependabot.yaml"];

/** Paths of docs.renovatebot.com, `configFilePatterns`. `package.json#renovate` is read below. */
const RENOVATE_FILES = [
  ...[
    "renovate.json",
    ".github/renovate.json",
    ".gitlab/renovate.json",
    ".renovaterc.json",
  ].flatMap((file) => [file, `${file}c`, `${file}5`]),
  ".renovaterc",
];

const DISCLOSURE_FILES = ["SECURITY.md", ".github/SECURITY.md", "docs/SECURITY.md"];

/** Folders whose manifests are not dependencies of the project. */
const NOT_THE_PROJECT =
  /(?:^|\/)(?:node_modules|bower_components|vendor|examples|__tests__|tests?|__fixtures__|fixtures|testdata)\//;

interface EcosystemRule {
  /** Dependabot `package-ecosystem`. */
  id: string;
  manifest: RegExp;
  /** A folder below one with a lockfile, and without its own, is a member of that project. */
  lock?: RegExp;
}

/** First match wins for a folder that two package managers of one language could claim. */
const RULES: readonly (EcosystemRule & { language: string })[] = [
  { language: "js", id: "bun", manifest: /^bun\.lock$/, lock: /^bun\.lock$/ },
  {
    language: "js",
    id: "npm",
    manifest: /^package\.json$/,
    lock: /^(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lock)$/,
  },
  { language: "python", id: "uv", manifest: /^uv\.lock$/, lock: /^uv\.lock$/ },
  {
    language: "python",
    id: "pip",
    manifest: /^(?:requirements[\w.-]*\.txt|pyproject\.toml|Pipfile|setup\.py)$/,
    lock: /^(?:poetry\.lock|pdm\.lock|Pipfile\.lock|uv\.lock)$/,
  },
  { language: "ruby", id: "bundler", manifest: /^Gemfile$/, lock: /^Gemfile\.lock$/ },
  { language: "go", id: "gomod", manifest: /^go\.mod$/ },
  { language: "rust", id: "cargo", manifest: /^Cargo\.toml$/, lock: /^Cargo\.lock$/ },
  { language: "php", id: "composer", manifest: /^composer\.json$/, lock: /^composer\.lock$/ },
  { language: "java", id: "maven", manifest: /^pom\.xml$/ },
  { language: "gradle", id: "gradle", manifest: /^(?:build|settings)\.gradle(?:\.kts)?$/ },
  { language: "elixir", id: "mix", manifest: /^mix\.exs$/, lock: /^mix\.lock$/ },
  { language: "dart", id: "pub", manifest: /^pubspec\.yaml$/, lock: /^pubspec\.lock$/ },
  { language: "dotnet", id: "nuget", manifest: /\.(?:cs|fs|vb)proj$/ },
  { language: "docker", id: "docker", manifest: /^Dockerfile$/ },
];

/** Not a package manifest: listed in an update file, no reason to ask for one. */
const INFRASTRUCTURE = new Set(["docker", "github-actions"]);

export function detectEcosystems(files: readonly string[]): PackageEcosystem[] {
  const names = new Map<string, string[]>();
  for (const file of files) {
    if (NOT_THE_PROJECT.test(file)) continue;
    const dir = path.posix.dirname(file);
    if (dir.split("/").some((part) => part.startsWith(".") && part !== ".")) continue;
    names.set(dir, [...(names.get(dir) ?? []), path.posix.basename(file)]);
  }

  const claimed = new Set<string>();
  const found = new Map<string, string[]>();
  for (const rule of RULES) {
    const { id, language, manifest, lock } = rule;
    const has = (dir: string, re: RegExp) => names.get(dir)?.some((name) => re.test(name)) ?? false;
    for (const dir of [...names.keys()].sort()) {
      if (claimed.has(`${language}:${dir}`) || !has(dir, manifest)) continue;
      if (lock && !has(dir, lock) && parents(dir).some((parent) => has(parent, lock))) continue;
      claimed.add(`${language}:${dir}`);
      found.set(id, [...(found.get(id) ?? []), dir === "." ? "/" : `/${dir}`]);
    }
  }
  if (files.some((file) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file))) {
    found.set("github-actions", ["/"]);
  }
  return [...found].map(([id, directories]) => ({ id, directories }));
}

function parents(dir: string): string[] {
  if (dir === ".") return [];
  const parts = dir.split("/");
  return [".", ...parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"))];
}

async function firstExisting(root: string, files: readonly string[]): Promise<string | undefined> {
  for (const file of files) if (await fileExists(path.join(root, file))) return file;
  return undefined;
}

async function updateConfig(root: string): Promise<string | undefined> {
  const file = await firstExisting(root, [...DEPENDABOT_FILES, ...RENOVATE_FILES]);
  if (file) return file;
  try {
    const manifest: unknown = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    if (manifest && typeof manifest === "object" && "renovate" in manifest) {
      return "package.json#renovate";
    }
  } catch {
    // No package.json, or not JSON.
  }
  return undefined;
}

/** `files`: the tracked files, or the entries of the root folder without Git. */
export async function detectSecurityBaseline(
  root: string,
  files: readonly string[],
): Promise<SecurityBaselineDetection> {
  return {
    ecosystems: detectEcosystems(files),
    updateConfig: await updateConfig(root),
    disclosureFile: await firstExisting(root, DISCLOSURE_FILES),
  };
}

/** Ecosystems with packages of their own; a Dockerfile or a workflow alone asks for nothing. */
export function packageEcosystems(baseline: SecurityBaselineDetection): string[] {
  return baseline.ecosystems.map(({ id }) => id).filter((id) => !INFRASTRUCTURE.has(id));
}
