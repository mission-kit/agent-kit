/**
 * What language, tools and commands a repository has. One detector per folder
 * (`detectFolder`) serves the root and its members. Every command in the result runs from the
 * root: `outcome-ledger test` and `conflicts propose` start them there.
 */
import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { DetectionEvidence, PackageManager, StackDetection, StackMember } from "../types.js";
import { fileExists, readJson } from "../utils/fs.js";
import { REPOSITORY_PROFILE_REL } from "./paths.js";

/** Folders that hold no member of the project: dependencies, output, samples. */
const NOT_A_MEMBER = new Set([
  "node_modules",
  "build",
  "dist",
  "out",
  "target",
  "vendor",
  "venv",
  "coverage",
  "example",
  "examples",
  "fixtures",
  "test",
  "tests",
]);

/** Folders whose children are the members (`apps/web`, `services/api`). */
const MEMBER_PARENTS = new Set([
  "apps",
  "clients",
  "crates",
  "libs",
  "modules",
  "packages",
  "projects",
  "services",
]);

/** Most folders looked at, so a huge directory stays cheap. */
const MAX_FOLDERS = 200;

/** What one folder says about itself; its commands run in that folder. */
interface FolderStack {
  language: string;
  framework?: string;
  packageManager?: PackageManager;
  evidence: DetectionEvidence[];
  /** The file that decided the language. */
  marker: string;
  scripts?: Record<string, string>;
  workspaces?: boolean;
  testCommands: string[];
  validationCommands: string[];
}

const read = (dir: string, name: string) => readFile(path.join(dir, name), "utf8").catch(() => "");

async function firstExisting(dir: string, names: readonly string[]): Promise<string | null> {
  for (const name of names) {
    if (await fileExists(path.join(dir, name))) return name;
  }
  return null;
}

function isFlutterPubspec(content: string): boolean {
  return /^\s*flutter:\s*$/m.test(content) || /sdk:\s*flutter\b/.test(content);
}

const DART_VALIDATION_COMMANDS = [
  "dart analyze --fatal-infos",
  "dart format --output=none --set-exit-if-changed .",
];

const KNOWN_PACKAGE_MANAGERS: readonly PackageManager[] = [
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "uv",
  "poetry",
  "pdm",
];

interface StackOverrideConfiguration {
  stack?: {
    language?: unknown;
    framework?: unknown;
    testCommands?: unknown;
    validationCommands?: unknown;
    workspaces?: unknown;
    packageManager?: unknown;
    scripts?: unknown;
    packageManagerEvidence?: unknown;
    members?: unknown;
  };
}

function isDetectionEvidenceArray(value: unknown): value is DetectionEvidence[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        item &&
        typeof item === "object" &&
        typeof (item as { value?: unknown }).value === "string" &&
        typeof (item as { source?: unknown }).source === "string",
    )
  );
}

/**
 * An operator can confirm a repository's stack (parity with `purpose` in
 * detect-repository.ts and `git.provider` in detect-git.ts) via
 * `.cursor/agent-kit.config.json#stack`. Once confirmed with a language and
 * at least one command, that value is the source of truth: it must not be
 * silently overwritten by the fresh scan on every `doctor` run, or the
 * operator's "this is Dart, test with `dart test`" override has no effect
 * (dogfood/cursor_stack_detection_no_dart_flutter_subdir_override_2026_09_15.md,
 * defect 3).
 *
 * The confirmed value is a full `StackDetection`, not just language and
 * commands: it must carry `packageManager`, `scripts` and any recorded
 * `packageManagerEvidence` straight through, or a scanner-populated profile
 * (e.g. `createProfile` in safe-fixes.ts writes the full `scan.stack` back to
 * this same file) silently drops `packageManager` on its very next
 * `--refresh-profile`, the same class of loss `readConfirmedPurpose` avoids
 * by round-tripping `categories`/`evidence`.
 */
async function readConfirmedStack(rootDir: string): Promise<StackDetection | undefined> {
  const configuration = await readJson<StackOverrideConfiguration>(
    path.join(rootDir, REPOSITORY_PROFILE_REL),
  );
  const configured = configuration?.stack;
  const language = configured?.language;
  if (!configured || typeof language !== "string" || !language || language === "unknown") {
    return undefined;
  }
  const testCommands = Array.isArray(configured.testCommands)
    ? configured.testCommands.filter((item): item is string => typeof item === "string")
    : [];
  const validationCommands = Array.isArray(configured.validationCommands)
    ? configured.validationCommands.filter((item): item is string => typeof item === "string")
    : [];
  if (testCommands.length === 0 && validationCommands.length === 0) return undefined;

  const packageManager =
    typeof configured.packageManager === "string" &&
    (KNOWN_PACKAGE_MANAGERS as readonly string[]).includes(configured.packageManager)
      ? (configured.packageManager as PackageManager)
      : undefined;
  const scripts =
    configured.scripts &&
    typeof configured.scripts === "object" &&
    !Array.isArray(configured.scripts)
      ? (configured.scripts as Record<string, string>)
      : undefined;
  const packageManagerEvidence: DetectionEvidence[] = isDetectionEvidenceArray(
    configured.packageManagerEvidence,
  )
    ? configured.packageManagerEvidence
    : [{ source: "configuration", value: `${REPOSITORY_PROFILE_REL}#stack.language` }];

  const members = Array.isArray(configured.members)
    ? configured.members.filter(
        (item): item is StackMember =>
          typeof item?.path === "string" && typeof item?.language === "string",
      )
    : [];

  return {
    language,
    framework: typeof configured.framework === "string" ? configured.framework : undefined,
    packageManager,
    scripts,
    workspaces: configured.workspaces === true,
    testCommands,
    validationCommands,
    hasProjectFiles: true,
    packageManagerEvidence,
    ...(members.length > 0 ? { members } : {}),
  };
}

interface PackageJson {
  packageManager?: string;
  scripts?: Record<string, string>;
  workspaces?: unknown;
}

const LOCKFILES: Array<[string, PackageManager]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lockb", "bun"],
  ["bun.lock", "bun"],
  ["package-lock.json", "npm"],
];

async function detectPackageManager(
  rootDir: string,
  packageJson: PackageJson,
): Promise<{ packageManager?: PackageManager; evidence: DetectionEvidence[] }> {
  const configured = packageJson.packageManager?.split("@")[0];
  if (configured && ["npm", "pnpm", "yarn", "bun"].includes(configured)) {
    return {
      packageManager: configured as PackageManager,
      evidence: [{ source: "configuration", value: `package.json#packageManager=${configured}` }],
    };
  }

  for (const [lockfile, packageManager] of LOCKFILES) {
    if (await fileExists(path.join(rootDir, lockfile))) {
      return {
        packageManager,
        evidence: [{ source: "file", value: lockfile }],
      };
    }
  }
  return { evidence: [] };
}

function commandsForScripts(scripts: Record<string, string>, packageManager?: PackageManager) {
  const runner = packageManager ?? "npm";
  const command = (name: string) => (runner === "npm" ? `npm run ${name}` : `${runner} ${name}`);
  const testCommands = Object.keys(scripts)
    .filter((name) => name === "test" || name.startsWith("test:"))
    // `npm init` writes a `test` script that only prints this and fails.
    .filter((name) => !/no test specified/.test(scripts[name] ?? ""))
    .map(command);
  const validationCommands = ["lint", "typecheck", "check", "build"]
    .filter((name) => scripts[name])
    .map(command);
  return { testCommands, validationCommands };
}

async function detectNode(dir: string): Promise<FolderStack> {
  const packageJson = (await readJson<PackageJson>(path.join(dir, "package.json"))) ?? {};
  const scripts = packageJson.scripts ?? {};
  const { packageManager, evidence } = await detectPackageManager(dir, packageJson);
  const next = await firstExisting(dir, ["next.config.js", "next.config.mjs", "next.config.ts"]);
  const nest = await firstExisting(dir, ["nest-cli.json"]);
  return {
    language: "node",
    framework: next ? "nextjs" : nest ? "nestjs" : "node",
    packageManager,
    evidence,
    marker: "package.json",
    scripts,
    workspaces:
      packageJson.workspaces !== undefined ||
      (await fileExists(path.join(dir, "pnpm-workspace.yaml"))),
    ...commandsForScripts(scripts, packageManager),
  };
}

const PYTHON_LOCKFILES: Array<[string, PackageManager]> = [
  ["uv.lock", "uv"],
  ["poetry.lock", "poetry"],
  ["pdm.lock", "pdm"],
];

/** Tools count only when a file of the project configures or requires them. */
async function detectPython(dir: string, marker: string): Promise<FolderStack> {
  const pyproject = await read(dir, "pyproject.toml");
  const requirements = (
    await Promise.all(
      ["requirements.txt", "requirements-dev.txt", "dev-requirements.txt"].map((name) =>
        read(dir, name),
      ),
    )
  ).join("\n");
  let packageManager: PackageManager | undefined;
  const evidence: DetectionEvidence[] = [];
  for (const [lockfile, manager] of PYTHON_LOCKFILES) {
    if (!(await fileExists(path.join(dir, lockfile)))) continue;
    packageManager = manager;
    evidence.push({ source: "file", value: lockfile });
    break;
  }
  if (!packageManager && /^\[tool\.poetry\]/m.test(pyproject)) {
    packageManager = "poetry";
    evidence.push({ source: "configuration", value: "pyproject.toml#tool.poetry" });
  }
  const run = packageManager ? `${packageManager} run ` : "";
  const requires = (name: string) =>
    new RegExp(`^\\s*["']?${name}\\b(?!-)`, "m").test(`${requirements}\n${pyproject}`) ||
    new RegExp(`["']${name}\\s*(\\[[^\\]]*\\])?\\s*([<>=!~;][^"']*)?["']`).test(pyproject);
  const pytest =
    /^\[tool\.pytest\b/m.test(pyproject) ||
    requires("pytest") ||
    (await firstExisting(dir, ["pytest.ini", "conftest.py", "tests/conftest.py"])) !== null ||
    /^\[pytest\]/m.test(await read(dir, "tox.ini")) ||
    /^\[tool:pytest\]/m.test(await read(dir, "setup.cfg"));
  const django = await fileExists(path.join(dir, "manage.py"));
  const ruff =
    /^\[tool\.ruff\b/m.test(pyproject) ||
    requires("ruff") ||
    (await firstExisting(dir, ["ruff.toml", ".ruff.toml"])) !== null;
  const mypy = /^\[tool\.mypy\b/m.test(pyproject) || (await fileExists(path.join(dir, "mypy.ini")));
  return {
    language: "python",
    framework: "python",
    packageManager,
    evidence,
    marker,
    testCommands: pytest ? [`${run}pytest`] : django ? [`${run}python manage.py test`] : [],
    validationCommands: [
      ...(ruff ? [`${run}ruff check .`] : []),
      ...(mypy ? [`${run}mypy .`] : []),
    ],
  };
}

async function detectDart(dir: string): Promise<FolderStack> {
  const flutter = isFlutterPubspec(await read(dir, "pubspec.yaml"));
  return {
    language: "dart",
    framework: flutter ? "flutter" : "dart",
    evidence: [],
    marker: "pubspec.yaml",
    testCommands: [flutter ? "flutter test" : "dart test"],
    validationCommands: DART_VALIDATION_COMMANDS,
  };
}

async function detectPhp(dir: string): Promise<FolderStack> {
  const composer = await readJson<{ scripts?: Record<string, unknown> }>(
    path.join(dir, "composer.json"),
  );
  const phpunit = await firstExisting(dir, ["phpunit.xml", "phpunit.xml.dist"]);
  return simple("php", "composer.json", [
    ...(composer?.scripts?.test ? ["composer test"] : phpunit ? ["vendor/bin/phpunit"] : []),
  ]);
}

async function detectRuby(dir: string): Promise<FolderStack> {
  const rspec = await firstExisting(dir, [".rspec", "spec"]);
  const rails = await firstExisting(dir, ["bin/rails"]);
  return simple("ruby", "Gemfile", rspec ? ["bundle exec rspec"] : rails ? ["bin/rails test"] : []);
}

function simple(
  language: string,
  marker: string,
  testCommands: string[] = [],
  validationCommands: string[] = [],
): FolderStack {
  return {
    language,
    framework: language,
    evidence: [],
    marker,
    testCommands,
    validationCommands,
  };
}

/** In order of precedence for a folder that has more than one. */
const DETECTORS: Array<[string, (dir: string, marker: string) => Promise<FolderStack>]> = [
  ["package.json", detectNode],
  ["pyproject.toml", detectPython],
  ["requirements.txt", detectPython],
  ["go.mod", async (_dir, marker) => simple("go", marker, ["go test ./..."])],
  ["Cargo.toml", async (_dir, marker) => simple("rust", marker, ["cargo test"], ["cargo check"])],
  ["composer.json", detectPhp],
  ["pubspec.yaml", detectDart],
  ["Gemfile", detectRuby],
  [
    "pom.xml",
    async (dir, marker) =>
      simple("java", marker, [(await firstExisting(dir, ["mvnw"])) ? "./mvnw test" : "mvn test"]),
  ],
  ["build.gradle", detectGradle],
  ["build.gradle.kts", detectGradle],
  ["mix.exs", async (_dir, marker) => simple("elixir", marker, ["mix test"])],
];

async function detectGradle(dir: string, marker: string): Promise<FolderStack> {
  const gradle = (await firstExisting(dir, ["gradlew"])) ? "./gradlew" : "gradle";
  return simple("java", marker, [`${gradle} test`]);
}

async function detectFolder(dir: string): Promise<FolderStack | null> {
  for (const [marker, detect] of DETECTORS) {
    if (await fileExists(path.join(dir, marker))) return detect(dir, marker);
  }
  return null;
}

async function subfolders(dir: string): Promise<string[]> {
  const entries: Dirent[] = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !NOT_A_MEMBER.has(e.name))
    .map((e) => e.name)
    .sort();
}

/** Member folders one level down, and two levels down under `MEMBER_PARENTS`. */
async function detectMembers(
  rootDir: string,
): Promise<Array<{ path: string; stack: FolderStack }>> {
  const folders: string[] = [];
  for (const name of await subfolders(rootDir)) {
    folders.push(name);
    if (!MEMBER_PARENTS.has(name)) continue;
    const children = await subfolders(path.join(rootDir, name));
    folders.push(...children.map((child) => `${name}/${child}`));
  }
  const found = await Promise.all(
    folders.slice(0, MAX_FOLDERS).map(async (rel) => {
      const stack = await detectFolder(path.join(rootDir, rel));
      return stack ? { path: rel, stack } : null;
    }),
  );
  return found.filter((member) => member !== null);
}

/**
 * The commands of a member as they run from the root. A shell runs them, so a folder name with
 * anything a shell could interpret gives no command.
 */
function fromRoot(member: string, commands: readonly string[]): string[] {
  if (!/^\w[\w./ -]*$/.test(member)) return [];
  const dir = member.includes(" ") ? `"${member}"` : member;
  return commands.map((command) => `(cd ${dir} && ${command})`);
}

/** Order in which members decide the main language of a repository with no manifest at its root. */
const MEMBER_LANGUAGES = ["dart", "node", "python", "go", "rust", "php"];

/** A `test` target in the root Makefile, for a repository that names no other test command. */
async function makeTest(rootDir: string): Promise<string[]> {
  return /^test\s*:(?!=)/m.test(await read(rootDir, "Makefile")) ? ["make test"] : [];
}

export async function detectStack(rootDir: string): Promise<StackDetection> {
  const confirmed = await readConfirmedStack(rootDir);
  if (confirmed) return confirmed;

  const root = await detectFolder(rootDir);
  const found = await detectMembers(rootDir);
  const members: StackMember[] = found.map(({ path: member, stack }) => ({
    path: member,
    language: stack.language,
  }));
  const listed = members.length > 0 ? { members } : {};

  if (root) {
    // The root's own commands stand for the members in its language; others need their own.
    const others = found.filter(({ stack }) => stack.language !== root.language);
    const testCommands = [
      ...root.testCommands,
      ...others.flatMap((m) => fromRoot(m.path, m.stack.testCommands)),
    ];
    return {
      language: root.language,
      framework: root.framework,
      packageManager: root.packageManager,
      ...(root.language === "node" || root.evidence.length > 0
        ? { packageManagerEvidence: root.evidence }
        : {}),
      ...(root.scripts ? { scripts: root.scripts } : {}),
      workspaces: root.workspaces ?? false,
      testCommands: testCommands.length > 0 ? testCommands : await makeTest(rootDir),
      validationCommands: [
        ...root.validationCommands,
        ...others.flatMap((m) => fromRoot(m.path, m.stack.validationCommands)),
      ],
      hasProjectFiles: true,
      ...listed,
    };
  }

  if (found.length > 0) {
    const rank = (language: string) => {
      const index = MEMBER_LANGUAGES.indexOf(language);
      return index < 0 ? MEMBER_LANGUAGES.length : index;
    };
    const main = [...found].sort((a, b) => rank(a.stack.language) - rank(b.stack.language))[0]
      ?.stack as FolderStack;
    const flutter = found.some(({ stack }) => stack.framework === "flutter");
    return {
      language: main.language,
      framework: main.language === "dart" && flutter ? "flutter" : main.framework,
      packageManager: main.packageManager,
      packageManagerEvidence: found.flatMap(({ path: member, stack }) => [
        { source: "file" as const, value: `${member}/${stack.marker}` },
        ...stack.evidence.map((item) => ({ ...item, value: `${member}/${item.value}` })),
      ]),
      ...(main.scripts ? { scripts: main.scripts } : {}),
      workspaces: true,
      testCommands: found.flatMap((m) => fromRoot(m.path, m.stack.testCommands)),
      validationCommands: found.flatMap((m) => fromRoot(m.path, m.stack.validationCommands)),
      hasProjectFiles: true,
      ...listed,
    };
  }

  return {
    language: "unknown",
    workspaces: false,
    testCommands: await makeTest(rootDir),
    validationCommands: [],
    hasProjectFiles: await fileExists(path.join(rootDir, "pnpm-workspace.yaml")),
  };
}
