import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RETIRED_MERGE_ALLOW_RULES } from "../generator/claude-permissions.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { installCommand } from "./install.js";

// The npm "behind" check is network-bound and irrelevant here.
vi.mock("../lifecycle/check-updates.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../lifecycle/check-updates.js")>();
  return { ...mod, warnIfRunningCliBehindNpm: async () => ({ status: "skipped" }) };
});

const KIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

async function consumer(): Promise<string> {
  const root = await makeTempDir("ak-install-detect-");
  await writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ packageManager: "npm@10.0.0", scripts: { test: "vitest run" } }),
  );
  await writeFile(path.join(root, "package-lock.json"), "{}");
  return root;
}

async function binDir(name: string): Promise<string> {
  const dir = await makeTempDir("ak-install-detect-bin-");
  await writeFile(path.join(dir, name), "#!/bin/sh\n", "utf8");
  await chmod(path.join(dir, name), 0o755);
  return dir;
}
const claudeBinDir = () => binDir("claude");

const recorded = async (root: string) =>
  JSON.parse(await readFile(path.join(root, ".cursor", "agent-kit.json"), "utf8")).harnesses;

/** Runs `install --yes` with the given PATH; `claude` undefined means no flag. */
async function runInstall(root: string, PATH: string, claude?: boolean): Promise<string> {
  vi.stubEnv("PATH", PATH);
  const out: string[] = [];
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => {
      out.push(parts.map(String).join(" "));
    });
  }
  const run = installCommand.run as unknown as (ctx: {
    args: Record<string, unknown>;
  }) => Promise<void>;
  await run({
    args: { _: [], cwd: root, yes: true, "force-root": true, registry: KIT_ROOT, claude },
  });
  return out.join("\n");
}

async function tree(root: string): Promise<string[]> {
  const files = await readdir(root, { recursive: true, withFileTypes: true });
  return files
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
    .sort();
}

const claudeFiles = async (root: string) =>
  (await tree(root)).filter((file) => file.startsWith(".claude"));

describe("install without a flag: Claude Code detection", { timeout: 60_000 }, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it.skipIf(process.platform === "win32")(
    "registers the commands and hooks when claude is on PATH",
    async () => {
      const root = await consumer();
      const out = await runInstall(root, await claudeBinDir());
      expect(out).toContain("Claude Code detected (`claude` is on PATH)");
      expect(out).toMatch(/Next: run \/[a-z-]+ in (the Grok Build desktop app or )?Claude Code/);
      expect(out).not.toContain("command adapters missing");
      const files = await claudeFiles(root);
      expect(files).toContain(path.join(".claude", "commands", "start-project.md"));
      const settings = await readFile(path.join(root, ".claude", "settings.json"), "utf8");
      expect(settings).toContain("hook session-start --format claude");
      expect(settings).toContain("guard shell --format claude");
      expect(await recorded(root)).toEqual(["claude"]);
    },
  );

  it("registers them when the project already has its own .claude/ files", async () => {
    const root = await consumer();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, ".claude", "settings.json"), '{"model":"opus"}\n', "utf8");
    const out = await runInstall(root, "");
    expect(out).toContain("found .claude/settings.json");
    expect(await claudeFiles(root)).toContain(path.join(".claude", "commands", "run-plan.md"));
    const settings = JSON.parse(await readFile(path.join(root, ".claude/settings.json"), "utf8"));
    expect(settings.model).toBe("opus");
  });

  it.skipIf(process.platform === "win32")(
    "--no-claude writes only the kit-load file and prints no advisory",
    async () => {
      const root = await consumer();
      const out = await runInstall(root, await claudeBinDir(), false);
      expect(await claudeFiles(root)).toEqual([path.join(".claude", "commands", "agent-kit.md")]);
      expect(out).not.toContain("Claude Code detected");
      expect(out).not.toContain("command adapters missing");
      expect(out).toContain("only the kit core is installed. Add one with --qwen or --codex.");
      expect(await recorded(root)).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "writes the Claude Code files when only Grok Build is there, unless --no-claude",
    async () => {
      const PATH = await binDir("grok");
      const root = await consumer();
      const out = await runInstall(root, PATH);
      expect(out.split("\n").filter((line) => line.includes("Grok Build detected"))).toHaveLength(
        1,
      );
      expect(out).toMatch(/Next: run \/[a-z-]+ in Grok Build /);
      expect(await claudeFiles(root)).toContain(path.join(".claude", "commands", "run-plan.md"));
      expect(await recorded(root)).toEqual(["claude"]);

      const optedOut = await consumer();
      expect(await runInstall(optedOut, PATH, false)).not.toContain("Grok Build detected");
      expect(await claudeFiles(optedOut)).toEqual([
        path.join(".claude", "commands", "agent-kit.md"),
      ]);
      expect(await recorded(optedOut)).toEqual([]);
    },
  );

  it("gives a Cursor-only project the same files as --no-claude, twice in a row", async () => {
    const plain = await consumer();
    const optedOut = await consumer();
    const out = await runInstall(plain, "");
    expect(out).not.toContain("Claude Code detected");
    expect(out).toContain(
      "only the kit core is installed. Add one with --claude or --qwen or --codex.",
    );
    expect(process.exitCode).toBeUndefined();
    expect(await recorded(plain)).toEqual([]);
    // No advice for an agent that is not there, no counters, and the next step comes last.
    expect(out).not.toContain("command adapters missing");
    expect(out).not.toContain("Repository readiness");
    expect(out.trimEnd().split("\n").at(-1)).toMatch(/^Next: run \/[a-z-]+ in /);
    await runInstall(optedOut, "", false);
    expect(await tree(plain)).toEqual(await tree(optedOut));
    await runInstall(plain, "");
    expect(await tree(plain)).toEqual(await tree(optedOut));
  });
});

describe("install --claude-statusline", { timeout: 60_000 }, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  async function run(root: string, extra: Record<string, unknown>): Promise<void> {
    vi.stubEnv("PATH", "");
    vi.stubEnv("CLAUDE_CONFIG_DIR", await makeTempDir("ak-install-statusline-home-"));
    for (const method of ["log", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation(() => {});
    }
    const cmd = installCommand.run as unknown as (ctx: {
      args: Record<string, unknown>;
    }) => Promise<void>;
    await cmd({
      args: { _: [], cwd: root, yes: true, "force-root": true, registry: KIT_ROOT, ...extra },
    });
  }

  it("detection and --claude never write the statusLine; the flag does", async () => {
    const root = await consumer();
    await run(root, { claude: true });
    const file = path.join(root, ".claude", "settings.json");
    expect(JSON.parse(await readFile(file, "utf8")).statusLine).toBeUndefined();
    await run(root, { claude: true, "claude-statusline": true });
    expect(JSON.parse(await readFile(file, "utf8")).statusLine).toEqual({
      type: "command",
      command: "agent-kit statusline",
      refreshInterval: 5,
    });
  });
});

describe("install --claude and the retired merge allow rows", { timeout: 60_000 }, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it("removes a recorded row once, says the effect, and keeps it when a person adds it back", async () => {
    const root = await consumer();
    const PATH = process.env.PATH ?? "";
    await runInstall(root, PATH, true);
    const settingsPath = path.join(root, ".claude", "settings.json");
    const ledgerPath = path.join(root, ".cursor", "agent-kit.claude-settings.json");
    const readJson = async (file: string) => JSON.parse(await readFile(file, "utf8"));
    const allowRows = async () => (await readJson(settingsPath)).permissions.allow ?? [];
    const setAllow = async (allow: readonly string[]) => {
      const settings = await readJson(settingsPath);
      settings.permissions.allow = allow;
      await writeFile(settingsPath, JSON.stringify(settings, null, 2), "utf8");
    };

    // What an earlier version left: the rows in the file and in the ledger.
    await setAllow(RETIRED_MERGE_ALLOW_RULES);
    const ledger = await readJson(ledgerPath);
    ledger.allowRowsWritten = [...RETIRED_MERGE_ALLOW_RULES];
    await writeFile(ledgerPath, JSON.stringify(ledger, null, 2), "utf8");

    const out = await runInstall(root, PATH, true);
    expect(await allowRows()).toEqual([]);
    for (const row of RETIRED_MERGE_ALLOW_RULES) expect(out).toContain(`- allow ${row} -- `);
    expect(out).toContain("until a person merges it");
    expect((await readJson(ledgerPath)).allowRowsWritten).toEqual([]);

    const mine = [RETIRED_MERGE_ALLOW_RULES[1] as string];
    await setAllow(mine);
    for (let run = 0; run < 2; run++) {
      expect(await runInstall(root, PATH, true)).not.toContain("- allow ");
      expect(await allowRows()).toEqual(mine);
    }
  });
});
