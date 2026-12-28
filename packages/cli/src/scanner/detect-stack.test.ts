import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import { detectStack } from "./detect-stack.js";

async function tmpRoot(prefix: string): Promise<string> {
  return makeTempDir(prefix);
}

// dogfood/cursor_stack_detection_no_dart_flutter_subdir_override_2026_09_15.md

describe("detectStack — Dart/Flutter (defect 1)", () => {
  it("detects a root dart package (no flutter: key)", async () => {
    const root = await tmpRoot("agent-kit-dart-");
    await writeFile(path.join(root, "pubspec.yaml"), "name: sample\nversion: 1.0.0\n");
    const result = await detectStack(root);
    expect(result.language).toBe("dart");
    expect(result.framework).toBe("dart");
    expect(result.testCommands).toEqual(["dart test"]);
    expect(result.validationCommands).toEqual([
      "dart analyze --fatal-infos",
      "dart format --output=none --set-exit-if-changed .",
    ]);
    expect(result.hasProjectFiles).toBe(true);
  });

  it("detects a root flutter package (flutter: key)", async () => {
    const root = await tmpRoot("agent-kit-flutter-");
    await writeFile(
      path.join(root, "pubspec.yaml"),
      ["name: sample", "dependencies:", "  flutter:", "    sdk: flutter", ""].join("\n"),
    );
    const result = await detectStack(root);
    expect(result.language).toBe("dart");
    expect(result.framework).toBe("flutter");
    expect(result.testCommands).toEqual(["flutter test"]);
  });
});

describe("detectStack — one-level subdirectory scan (defect 2)", () => {
  it("finds a Dart core/ + Flutter app/ monorepo with no root manifest", async () => {
    const root = await tmpRoot("agent-kit-monorepo-");
    await mkdir(path.join(root, "core"));
    await mkdir(path.join(root, "app"));
    await writeFile(path.join(root, "core", "pubspec.yaml"), "name: core\n");
    await writeFile(
      path.join(root, "app", "pubspec.yaml"),
      ["name: app", "dependencies:", "  flutter:", "    sdk: flutter", ""].join("\n"),
    );
    await writeFile(path.join(root, "README.md"), "# sample\n");

    const result = await detectStack(root);
    expect(result.language).toBe("dart");
    expect(result.framework).toBe("flutter");
    expect(result.workspaces).toBe(true);
    // The purpose cascade (detectPurpose's `stack.hasProjectFiles` -> "application")
    // is exactly what was broken: root has no manifest, so this must flip true.
    expect(result.hasProjectFiles).toBe(true);
    expect(result.testCommands.sort()).toEqual([
      "(cd app && flutter test)",
      "(cd core && dart test)",
    ]);
    expect(result.packageManagerEvidence).toEqual(
      expect.arrayContaining([
        { source: "file", value: "core/pubspec.yaml" },
        { source: "file", value: "app/pubspec.yaml" },
      ]),
    );
  });

  it("finds a node package one level down when the root has no manifest", async () => {
    const root = await tmpRoot("agent-kit-nested-node-");
    await mkdir(path.join(root, "service"));
    await writeFile(
      path.join(root, "service", "package.json"),
      JSON.stringify({ scripts: { test: "vitest run" } }),
    );
    const result = await detectStack(root);
    expect(result.language).toBe("node");
    expect(result.workspaces).toBe(true);
    expect(result.hasProjectFiles).toBe(true);
    expect(result.testCommands).toEqual(["(cd service && npm run test)"]);
  });

  it("does not scan subdirectories when the root already has a manifest", async () => {
    const root = await tmpRoot("agent-kit-root-manifest-");
    await writeFile(path.join(root, "package.json"), JSON.stringify({}));
    await mkdir(path.join(root, "vendor"));
    await writeFile(path.join(root, "vendor", "pubspec.yaml"), "name: unrelated\n");
    const result = await detectStack(root);
    expect(result.language).toBe("node");
    expect(result.workspaces).toBe(false);
  });

  it("skips node_modules, .git, build, and .dart_tool when scanning subdirectories", async () => {
    const root = await tmpRoot("agent-kit-skip-dirs-");
    await mkdir(path.join(root, "node_modules", "some-pkg"), { recursive: true });
    await writeFile(path.join(root, "node_modules", "some-pkg", "package.json"), "{}");
    await mkdir(path.join(root, ".dart_tool"));
    await writeFile(path.join(root, ".dart_tool", "pubspec.yaml"), "name: generated\n");
    const result = await detectStack(root);
    expect(result.language).toBe("unknown");
    expect(result.hasProjectFiles).toBe(false);
  });

  it("names Ruby one level down and gives no test command without a test setup", async () => {
    const root = await tmpRoot("agent-kit-gemfile-subdir-");
    await mkdir(path.join(root, "api"));
    await writeFile(path.join(root, "api", "Gemfile"), "source 'https://rubygems.org'\n");
    const result = await detectStack(root);
    expect(result.language).toBe("ruby");
    expect(result.workspaces).toBe(true);
    expect(result.hasProjectFiles).toBe(true);
    expect(result.testCommands).toEqual([]);
  });
});

describe("detectStack — tools and members", () => {
  async function repo(files: Record<string, string>): Promise<string> {
    const root = await tmpRoot("agent-kit-stack-");
    for (const [name, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await writeFile(path.join(root, name), content);
    }
    return root;
  }

  it("reads uv, pytest, ruff and mypy from pyproject.toml", async () => {
    const result = await detectStack(
      await repo({
        "uv.lock": "",
        "pyproject.toml":
          '[project]\nname = "api"\n[dependency-groups]\ndev = ["pytest>=8"]\n[tool.ruff]\nline-length = 100\n[tool.mypy]\nstrict = true\n',
      }),
    );
    expect(result.packageManager).toBe("uv");
    expect(result.testCommands).toEqual(["uv run pytest"]);
    expect(result.validationCommands).toEqual(["uv run ruff check .", "uv run mypy ."]);
  });

  it("knows a requirements.txt project, and that a pytest plugin is not pytest", async () => {
    const withTests = await detectStack(await repo({ "requirements.txt": "flask==3.0\npytest\n" }));
    expect(withTests.language).toBe("python");
    expect(withTests.testCommands).toEqual(["pytest"]);
    const plugin = await detectStack(await repo({ "requirements.txt": "pytest-cov\n" }));
    expect(plugin.testCommands).toEqual([]);
  });

  it("uses manage.py for Django without pytest", async () => {
    const result = await detectStack(
      await repo({ "requirements.txt": "Django\n", "manage.py": "" }),
    );
    expect(result.testCommands).toEqual(["python manage.py test"]);
  });

  it("ignores the failing test script that npm init writes", async () => {
    const test = 'echo "Error: no test specified" && exit 1';
    const result = await detectStack(
      await repo({ "package.json": JSON.stringify({ scripts: { test, build: "tsc" } }) }),
    );
    expect(result.testCommands).toEqual([]);
    expect(result.validationCommands).toEqual(["npm run build"]);
  });

  it("adds the commands of members in another language, run from the root", async () => {
    const result = await detectStack(
      await repo({
        "package.json": JSON.stringify({ workspaces: ["apps/*"], scripts: { test: "vitest run" } }),
        "pnpm-lock.yaml": "",
        "apps/web/package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
        "services/api/go.mod": "module api\n",
      }),
    );
    expect(result.members).toEqual([
      { path: "apps/web", language: "node" },
      { path: "services/api", language: "go" },
    ]);
    expect(result.testCommands).toEqual(["pnpm test", "(cd services/api && go test ./...)"]);
  });

  it("gives no command for a folder name that a shell would interpret", async () => {
    const result = await detectStack(
      await repo({ "a $(id)/go.mod": "module a\n", "b c/go.mod": "module b\n" }),
    );
    expect(result.members).toHaveLength(2);
    expect(result.testCommands).toEqual(['(cd "b c" && go test ./...)']);
  });

  it("uses make test only when nothing else names a test command", async () => {
    const makefile = "test:\n\t./run-tests.sh\n";
    expect((await detectStack(await repo({ Makefile: makefile }))).testCommands).toEqual([
      "make test",
    ]);
    const go = await detectStack(await repo({ Makefile: makefile, "go.mod": "module x\n" }));
    expect(go.testCommands).toEqual(["go test ./..."]);
    const variable = await detectStack(await repo({ Makefile: "test := 1\n" }));
    expect(variable.testCommands).toEqual([]);
  });
});

describe("detectStack — operator stack override (defect 3)", () => {
  it("accepts a confirmed stack from .cursor/agent-kit.config.json, parity with purpose/git.provider", async () => {
    const root = await tmpRoot("agent-kit-stack-override-");
    await mkdir(path.join(root, ".cursor"), { recursive: true });
    await writeFile(
      path.join(root, ".cursor", "agent-kit.config.json"),
      JSON.stringify({
        stack: {
          language: "dart",
          framework: "flutter",
          testCommands: ["dart test", "flutter test"],
          validationCommands: ["dart analyze --fatal-infos"],
        },
      }),
    );
    // Even with node evidence present, the confirmed override wins (same
    // reconcile rule as readConfirmedPurpose / detectProvider).
    await writeFile(path.join(root, "package.json"), JSON.stringify({}));

    const result = await detectStack(root);
    expect(result.language).toBe("dart");
    expect(result.framework).toBe("flutter");
    expect(result.testCommands).toEqual(["dart test", "flutter test"]);
    expect(result.hasProjectFiles).toBe(true);
    expect(result.packageManagerEvidence).toEqual([
      { source: "configuration", value: ".cursor/agent-kit.config.json#stack.language" },
    ]);
  });

  it("round-trips packageManager and scripts through a scanner-written profile instead of dropping them", async () => {
    // Regression: createProfile (safe-fixes.ts) writes the FULL scan.stack
    // (including packageManager/scripts) back to .cursor/agent-kit.config.json
    // on every --refresh-profile / --fix-safe run. Once that write includes a
    // language + a command, readConfirmedStack must treat it as confirmed
    // (defect 3) WITHOUT silently dropping packageManager/scripts on the very
    // next scan — otherwise a pnpm repo loses `packageManager: "pnpm"` from
    // its own profile the first time doctor --refresh-profile runs twice.
    const root = await tmpRoot("agent-kit-stack-roundtrip-");
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({
        packageManager: "pnpm@9.0.0",
        scripts: { test: "vitest run", lint: "biome check ." },
      }),
    );
    const firstScan = await detectStack(root);
    expect(firstScan.packageManager).toBe("pnpm");
    expect(firstScan.scripts).toEqual({ test: "vitest run", lint: "biome check ." });

    // Simulate createProfile writing the scanned stack back to the profile.
    await mkdir(path.join(root, ".cursor"), { recursive: true });
    await writeFile(
      path.join(root, ".cursor", "agent-kit.config.json"),
      JSON.stringify({ stack: firstScan }),
    );

    const secondScan = await detectStack(root);
    expect(secondScan.language).toBe("node");
    expect(secondScan.packageManager).toBe("pnpm");
    expect(secondScan.scripts).toEqual({ test: "vitest run", lint: "biome check ." });
    expect(secondScan.packageManagerEvidence).toEqual(firstScan.packageManagerEvidence);
  });

  it("ignores a stack override with no commands (not a confirmed override)", async () => {
    const root = await tmpRoot("agent-kit-stack-override-empty-");
    await mkdir(path.join(root, ".cursor"), { recursive: true });
    await writeFile(
      path.join(root, ".cursor", "agent-kit.config.json"),
      JSON.stringify({ stack: { language: "dart" } }),
    );
    await writeFile(path.join(root, "package.json"), JSON.stringify({}));
    const result = await detectStack(root);
    expect(result.language).toBe("node");
  });

  it("ignores an unknown-language stack override", async () => {
    const root = await tmpRoot("agent-kit-stack-override-unknown-");
    await mkdir(path.join(root, ".cursor"), { recursive: true });
    await writeFile(
      path.join(root, ".cursor", "agent-kit.config.json"),
      JSON.stringify({ stack: { language: "unknown", testCommands: ["x"] } }),
    );
    const result = await detectStack(root);
    expect(result.language).toBe("unknown");
  });
});
