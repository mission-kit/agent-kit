import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAgentKitCli, resolveGuardProbeArgv } from "../invariants/hooks-health.js";
import { assessEnvironment } from "../readiness/env-checks.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { findOnPath } from "../utils/find-on-path.js";
import { KIT_SOURCE_PATHS } from "../utils/kit-paths.js";
import { hookCliResolvable } from "./hook-cli.js";

const repoRoot = path.resolve(fileURLToPath(import.meta.url), "../../../../..");
const RESOLVER = path.join(repoRoot, KIT_SOURCE_PATHS.hooksAgent, "resolve-agent-kit.sh");
const BASE_PATH = "/usr/bin:/bin";

async function executable(file: string): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "#!/bin/sh\n", "utf8");
  await chmod(file, 0o755);
  return file;
}

/** The CLI the shipped shell resolver picks for `root`, or null when it finds none. */
function resolveInShell(root: string, env: Record<string, string>): string | null {
  const result = spawnSync(
    "/bin/sh",
    ["-c", '. "$1" && resolve_agent_kit && printf %s "$AGENT_KIT_RESOLVED"', "sh", RESOLVER],
    {
      cwd: root,
      env: { PATH: BASE_PATH, HOME: root, _AGENT_KIT_HOOK_ROOT: root, ...env },
      encoding: "utf8",
    },
  );
  expect(result.stderr).toBe("");
  return result.status === 0 ? result.stdout : null;
}

describe.skipIf(process.platform === "win32")("hook CLI: shell and TypeScript resolvers", () => {
  afterEach(() => vi.unstubAllEnvs());

  const NEW = "MISSIONKIT_HOOK_BIN";
  const OLD = "AGENT_KIT_HOOK_BIN";
  const cases: [string, Record<string, string>, string | null][] = [
    ["neither set", {}, null],
    ["old only", { [OLD]: "old" }, "old"],
    ["new only", { [NEW]: "new" }, "new"],
    ["both", { [NEW]: "new", [OLD]: "old" }, "new"],
    ["new empty, old set", { [NEW]: "", [OLD]: "old" }, null],
    ["old empty", { [OLD]: "" }, null],
  ];

  it.each(cases)("%s", async (_name, vars, winner) => {
    const base = await makeTempDir("ak-hook-bin-");
    const bins: Record<string, string> = {
      old: await executable(path.join(base, "old bin", "agent-kit")),
      new: await executable(path.join(base, "new bin", "agent-kit")),
    };
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(vars)) env[key] = value && (bins[value] as string);
    vi.stubEnv("PATH", BASE_PATH);
    for (const key of [NEW, OLD]) vi.stubEnv(key, env[key]);

    // Once without another CLI and once with a project one, which an override must beat.
    const bare = path.join(base, "bare");
    await mkdir(bare);
    const project = path.join(base, "project");
    const local = await executable(path.join(project, "node_modules", ".bin", "agent-kit"));
    for (const [root, fallback] of [
      [bare, null],
      [project, local],
    ] as const) {
      const expected = winner ? (bins[winner] as string) : fallback;
      expect(resolveInShell(root, env)).toBe(expected);
      expect(await resolveGuardProbeArgv(root)).toEqual(expected ? [expected] : null);
      expect(await resolveAgentKitCli(root)).toBe(expected);
      expect(await hookCliResolvable(root, { binOnPath: false })).toBe(expected !== null);
    }
  });

  /** File contents by kind; every `missionkit` but `other` is this CLI. */
  const KINDS: Record<string, string> = {
    bundle: "#!/usr/bin/env node\n// @dadado/agent-kit-cli\n",
    wrapper: readFileSync(path.join(repoRoot, "packages/missionkit/bin.js"), "utf8"),
    pnpm: '#!/bin/sh\nbasedir=x\nexec node "$basedir/../missionkit/bin.js" "$@"\n',
    unmarked: '#!/usr/bin/env node\nimport "./chunk-A.js";\n',
    other: "#!/bin/sh\necho another program\n",
    shim: "\x7fELF version manager",
  };
  const B = "node_modules/.bin";
  const D = "packages/cli/dist/index.js";
  // [name, files as path -> kind (+ "-x": no execute bit, "dir": a directory), expected]
  const layouts: [string, Record<string, string>, string | null][] = [
    ["project: only missionkit", { [`${B}/missionkit`]: "wrapper" }, `${B}/missionkit`],
    ["project: only agent-kit", { [`${B}/agent-kit`]: "bundle" }, `${B}/agent-kit`],
    [
      "project: both",
      { [`${B}/missionkit`]: "bundle", [`${B}/agent-kit`]: "bundle" },
      `${B}/missionkit`,
    ],
    [
      "project: a release without the banner",
      { [`${B}/missionkit`]: "unmarked", [`${B}/agent-kit`]: "unmarked" },
      `${B}/agent-kit`,
    ],
    [
      "project: another missionkit does not beat a global agent-kit",
      { [`${B}/missionkit`]: "other", "path/agent-kit": "bundle" },
      "path/agent-kit",
    ],
    [
      "project: not executable",
      { [`${B}/missionkit`]: "wrapper -x", [`${B}/agent-kit`]: "bundle -x" },
      null,
    ],
    [
      "project: directories",
      { [`${B}/missionkit`]: "dir", [`${B}/agent-kit`]: "dir", "path/agent-kit": "bundle" },
      "path/agent-kit",
    ],
    ["factory dist before PATH", { [D]: "bundle -x", "path/missionkit": "bundle" }, D],
    [
      "project missionkit before dist",
      { [D]: "bundle", [`${B}/missionkit`]: "pnpm" },
      `${B}/missionkit`,
    ],
    ["PATH: only missionkit", { "path/missionkit": "wrapper" }, "path/missionkit"],
    ["PATH: only agent-kit", { "path/agent-kit": "unmarked" }, "path/agent-kit"],
    ["PATH: both", { "path/missionkit": "wrapper", "path/agent-kit": "bundle" }, "path/missionkit"],
    ["PATH: only another missionkit", { "path/missionkit": "other" }, null],
    [
      "PATH: another missionkit and agent-kit",
      { "path/missionkit": "other", "path/agent-kit": "bundle" },
      "path/agent-kit",
    ],
    ["PATH: only a version-manager shim", { "shims/missionkit": "shim" }, "shims/missionkit"],
    [
      "PATH: version-manager shims for both",
      { "shims/missionkit": "shim", "shims/agent-kit": "shim" },
      "shims/agent-kit",
    ],
    [
      "PATH: not executable",
      { "path/missionkit": "wrapper -x", "path/agent-kit": "bundle -x" },
      null,
    ],
  ];

  it.each(layouts)("%s", async (_name, files, expected) => {
    const root = path.join(await makeTempDir("ak-hook-names-"), "my repo");
    await mkdir(root);
    for (const [rel, spec] of Object.entries(files)) {
      const file = path.join(root, rel);
      if (spec === "dir") {
        await mkdir(file, { recursive: true });
        continue;
      }
      const [kind, noExec] = spec.split(" ");
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, KINDS[kind as string] as string);
      await chmod(file, noExec ? 0o644 : 0o755);
    }
    // Hermetic PATH: only what the resolver runs, so no CLI of this machine is found.
    const tools = path.join(root, "tools");
    await mkdir(tools);
    for (const tool of ["head", "grep", "dirname"]) {
      const real = await findOnPath(tool);
      if (real) await symlink(real, path.join(tools, tool));
    }
    const PATH = [path.join(root, "path"), path.join(root, "shims"), tools].join(":");
    vi.stubEnv("PATH", PATH);
    for (const key of [NEW, OLD]) vi.stubEnv(key, undefined);

    const want = expected && path.join(root, expected);
    const inShell = resolveInShell(root, { PATH });
    const shellFile = inShell?.startsWith("node ")
      ? inShell.slice("node ".length)
      : inShell && !inShell.includes("/")
        ? await findOnPath(inShell)
        : inShell;
    expect(shellFile).toBe(want);
    expect(await resolveAgentKitCli(root)).toBe(want);
    const env = await assessEnvironment();
    expect(await hookCliResolvable(root, { binOnPath: env.binOnPath })).toBe(want !== null);
    if (expected?.startsWith("path/") || expected?.startsWith("shims/")) {
      expect(env.binPath).toBe(want);
    }
  });
});
