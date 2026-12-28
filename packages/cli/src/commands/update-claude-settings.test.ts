import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderClaudeMd, SHIPPED_COMMIT_SECTION } from "../generator/claude-kit-load.js";
import {
  INTERACTIVE_DENY_RULES,
  RETIRED_MERGE_ALLOW_RULES,
} from "../generator/claude-permissions.js";
import { mergeSessionStartHookIntoSettings } from "../generator/claude-session-start-hook.js";
import { KIT_VERSION } from "../lifecycle/version.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { logger } from "../utils/logger.js";
import { applyUpdateAtRoot, updateCommand } from "./update.js";

/** Local registry: the default one is a git fetch, which can outlast the test timeout. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

vi.mock("../lifecycle/sync.js", () => ({
  syncFromManifest: vi.fn(async () => ({
    written: [],
    removed: [],
    collisions: [],
    skippedProtected: [],
    missing: [],
    unchanged: [],
    preservedCustomized: [],
    skippedSymlink: [],
  })),
}));

async function fixture(
  protectedGlobs: string[] = [],
  opts: { projectCli?: boolean } = {},
): Promise<string> {
  const root = await makeTempDir("ak-update-claude-drift-");
  await mkdir(path.join(root, ".cursor"), { recursive: true });
  if (opts.projectCli ?? true) {
    // A project-local CLI the hooks resolve, so the "hooks are off" block does not depend on
    // an `agent-kit` on the test machine's PATH.
    await mkdir(path.join(root, "node_modules", ".bin"), { recursive: true });
    await writeFile(path.join(root, "node_modules", ".bin", "agent-kit"), "#!/bin/sh\n", {
      mode: 0o755,
    });
  }
  await writeFile(
    path.join(root, ".cursor", "agent-kit.json"),
    JSON.stringify({
      schemaVersion: 1,
      version: KIT_VERSION,
      protected: protectedGlobs,
      installedAt: "2026-07-30T00:00:00.000Z",
    }),
    "utf8",
  );
  return root;
}

/** `"detect"` runs without --claude or --no-claude. */
async function runUpdate(
  root: string,
  claude: boolean | "detect" = false,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const out: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...p: unknown[]) => {
    out.push(p.map(String).join(" "));
  });
  try {
    await (
      updateCommand.run as unknown as (ctx: { args: Record<string, unknown> }) => Promise<void>
    )({
      args: {
        _: [],
        cwd: root,
        check: false,
        json: false,
        "respect-prefs": false,
        stamp: false,
        "seed-overlay": false,
        claude: claude === "detect" ? undefined : claude,
        registry: REPO_ROOT,
        url: undefined as unknown as string,
        ref: undefined as unknown as string,
        refresh: false,
        ...extra,
      },
    });
  } finally {
    spy.mockRestore();
  }
  return out.join("\n");
}

const SETTINGS = ".claude/settings.json";
const LEDGER = ".cursor/agent-kit.claude-settings.json";

function settingsMissingRow(row: string): string {
  const merged = mergeSessionStartHookIntoSettings(null).content as string;
  const parsed = JSON.parse(merged);
  parsed.permissions.deny = parsed.permissions.deny.filter((r: string) => r !== row);
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

// A full updateCommand run takes ~5 s on a slow hosted runner; the 5 s default timed out and the
// still-running update leaked "Update complete" into the next test's captured log.
describe("update --claude (opt-in ledger-aware merge)", { timeout: 30_000 }, () => {
  const originalExitCode = process.exitCode;
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = originalExitCode;
  });

  it("writes the ambiguous row with install authority, creates the ledger, leaves manifest.protected alone", async () => {
    const row = INTERACTIVE_DENY_RULES[0] as string;
    const root = await fixture([SETTINGS]);
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await writeFile(path.join(root, SETTINGS), settingsMissingRow(row), "utf8");

    const out = await runUpdate(root, true);

    const settings = JSON.parse(await readFile(path.join(root, SETTINGS), "utf8"));
    expect(settings.permissions.deny).toContain(row);
    const ledger = JSON.parse(await readFile(path.join(root, LEDGER), "utf8"));
    expect(ledger.denyRowsWritten).toContain(row);
    expect(out).toContain("Claude settings");
    expect(out).not.toContain("Claude settings drift");
    const manifest = JSON.parse(
      await readFile(path.join(root, ".cursor", "agent-kit.json"), "utf8"),
    );
    expect(manifest.protected).toEqual([SETTINGS]);
  });

  it("prints a permissions changed block naming each added row, once, and adds no allow row", async () => {
    const root = await fixture();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    const parsed = JSON.parse(mergeSessionStartHookIntoSettings(null).content as string);
    delete parsed.permissions;
    await writeFile(path.join(root, SETTINGS), `${JSON.stringify(parsed, null, 2)}\n`, "utf8");

    const out = await runUpdate(root, true);

    expect(out).toContain(`Permissions changed in ${SETTINGS}:`);
    for (const row of INTERACTIVE_DENY_RULES) expect(out).toContain(`+ deny ${row}`);
    expect(out).not.toContain("+ allow");
    expect(out).not.toMatch(/WARNING/);

    const again = await runUpdate(root, true);
    expect(again).not.toContain("Permissions changed");
  });

  it("without a CLI for the hooks, a run ends with the block that says the hooks are off (issue #172)", async () => {
    const root = await fixture([], { projectCli: false });
    await mkdir(path.join(root, ".claude"), { recursive: true });
    const hookBin = process.env.AGENT_KIT_HOOK_BIN;
    delete process.env.AGENT_KIT_HOOK_BIN;
    const env = await import("../readiness/env-checks.js");
    const assess = vi
      .spyOn(env, "assessEnvironment")
      .mockImplementation(
        async () => ({ binOnPath: false }) as Awaited<ReturnType<typeof env.assessEnvironment>>,
      );
    const warned: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((...p: unknown[]) => {
      warned.push(p.map(String).join(" "));
    });
    try {
      const out = await runUpdate(root, true, { yes: true });
      const settings = JSON.parse(await readFile(path.join(root, SETTINGS), "utf8"));
      expect(settings.permissions.allow).toBeUndefined();
      expect(settings.permissions.deny.length).toBeGreaterThan(0);
      expect(out).not.toContain("+ allow");
      expect(warned.join("\n")).toContain("Hooks are off");
      expect(warned.at(-1)).toMatch(/^─+$/);
    } finally {
      assess.mockRestore();
      warn.mockRestore();
      if (hookBin !== undefined) process.env.AGENT_KIT_HOOK_BIN = hookBin;
    }
  });

  it("removes the merge allow rows the ledger records, keeps the user's, and prints each one", async () => {
    const operatorRow = "Bash(gh pr merge --squash *)";
    const root = await fixture();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await runUpdate(root, true);
    // The state an earlier kit version left, plus a row of the user.
    const settings = JSON.parse(await readFile(path.join(root, SETTINGS), "utf8"));
    settings.permissions.allow = [...RETIRED_MERGE_ALLOW_RULES, operatorRow];
    await writeFile(path.join(root, SETTINGS), JSON.stringify(settings, null, 2), "utf8");
    const ledger = JSON.parse(await readFile(path.join(root, LEDGER), "utf8"));
    ledger.allowRowsWritten = [...RETIRED_MERGE_ALLOW_RULES];
    await writeFile(path.join(root, LEDGER), JSON.stringify(ledger, null, 2), "utf8");

    const drift = await runUpdate(root, false);
    expect(drift).toContain("Remove from permissions.allow");
    expect(drift).toContain("until a person merges it");
    const before = JSON.parse(await readFile(path.join(root, SETTINGS), "utf8"));
    expect(before.permissions.allow).toEqual([...RETIRED_MERGE_ALLOW_RULES, operatorRow]);

    const out = await runUpdate(root, true);

    const after = JSON.parse(await readFile(path.join(root, SETTINGS), "utf8"));
    expect(after.permissions.allow).toEqual([operatorRow]);
    expect(after.permissions.deny).toEqual(settings.permissions.deny);
    expect(after.hooks).toEqual(settings.hooks);
    for (const row of RETIRED_MERGE_ALLOW_RULES) expect(out).toContain(`- allow ${row} -- `);
    expect(out).not.toContain(`- allow ${operatorRow}`);
    expect(out).toContain("until a person merges it");
    expect(out).toContain("## Staging merge route");

    // The ledger forgets them: the same row added by the user afterwards stays.
    expect(JSON.parse(await readFile(path.join(root, LEDGER), "utf8")).allowRowsWritten).toEqual(
      [],
    );
    after.permissions.allow = [RETIRED_MERGE_ALLOW_RULES[0]];
    await writeFile(path.join(root, SETTINGS), JSON.stringify(after, null, 2), "utf8");
    expect(await runUpdate(root, true)).not.toContain("Permissions changed");
    expect(await runUpdate(root, true)).not.toContain("Permissions changed");
    const final = JSON.parse(await readFile(path.join(root, SETTINGS), "utf8"));
    expect(final.permissions.allow).toEqual([RETIRED_MERGE_ALLOW_RULES[0]]);
  });

  it("a row the ledger says was deleted stays deleted", async () => {
    const row = INTERACTIVE_DENY_RULES[0] as string;
    const root = await fixture();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    const body = settingsMissingRow(row);
    await writeFile(path.join(root, SETTINGS), body, "utf8");
    await writeFile(
      path.join(root, LEDGER),
      JSON.stringify({
        schemaVersion: 1,
        denyRowsWritten: [...INTERACTIVE_DENY_RULES],
        hookEntriesWritten: [],
      }),
      "utf8",
    );
    await runUpdate(root, true);
    expect(await readFile(path.join(root, SETTINGS), "utf8")).toBe(body);
  });

  it("symlinked settings.json outside the project -> exit 1, no success line, target untouched", async () => {
    const root = await fixture();
    const outside = await makeTempDir("ak-update-claude-outside-");
    const target = path.join(outside, "settings.json");
    await writeFile(target, "{}\n", "utf8");
    await mkdir(path.join(root, ".claude"), { recursive: true });
    await symlink(target, path.join(root, SETTINGS));
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...p: unknown[]) => {
      errors.push(p.map(String).join(" "));
    });
    const out = await runUpdate(root, true);
    expect(process.exitCode).toBe(1);
    expect(out).not.toContain("Update complete");
    expect(errors.join("\n")).toContain("symlink");
    expect(await readFile(target, "utf8")).toBe("{}\n");
    await expect(readFile(path.join(root, LEDGER), "utf8")).rejects.toThrow();
  });

  it("symlinked ledger -> exit 1, settings untouched", async () => {
    const row = INTERACTIVE_DENY_RULES[0] as string;
    const root = await fixture();
    const outside = await makeTempDir("ak-update-claude-outside-");
    await mkdir(path.join(root, ".claude"), { recursive: true });
    const body = settingsMissingRow(row);
    await writeFile(path.join(root, SETTINGS), body, "utf8");
    await symlink(path.join(outside, "ledger.json"), path.join(root, LEDGER));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const out = await runUpdate(root, true);
    expect(process.exitCode).toBe(1);
    expect(out).not.toContain("Update complete");
    expect(await readFile(path.join(root, SETTINGS), "utf8")).toBe(body);
  });

  describe("command adapters", () => {
    async function addSource(root: string, name: string) {
      await mkdir(path.join(root, ".cursor", "commands"), { recursive: true });
      await writeFile(
        path.join(root, ".cursor", "commands", `${name}.md`),
        `---\nname: ${name}\ndescription: ${name} command\n---\n`,
        "utf8",
      );
    }

    async function snapshot(root: string): Promise<Map<string, string>> {
      const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter((e) =>
        e.isFile(),
      );
      const map = new Map<string, string>();
      for (const e of files) {
        const abs = path.join(e.parentPath, e.name);
        map.set(path.relative(root, abs), await readFile(abs, "utf8"));
      }
      return map;
    }

    it("generates adapters on a dirty tree; only .claude/**, the shared ledgers and .gitignore change", async () => {
      const root = await fixture();
      await addSource(root, "run-plan");
      await addSource(root, "handoff");
      await writeFile(path.join(root, "src-wip.ts"), "export const dirty = 1;\n", "utf8");
      await writeFile(path.join(root, "README.md"), "# uncommitted edit\n", "utf8");
      const before = await snapshot(root);

      const out = await runUpdate(root, true);

      expect(out).toContain("Claude command adapters: 2 written");
      const adapter = await readFile(path.join(root, ".claude/commands/run-plan.md"), "utf8");
      expect(adapter).toContain(".cursor/commands/run-plan.md");
      const after = await snapshot(root);
      const allowed = (rel: string) =>
        rel.startsWith(".claude/") ||
        rel === ".cursor/agent-kit.managed-hashes.json" ||
        rel === LEDGER ||
        rel === ".gitignore" ||
        rel === ".cursor/agent-kit.json";
      for (const [rel, content] of after) {
        if (before.get(rel) === content) continue;
        expect(allowed(rel), `unexpected write: ${rel}`).toBe(true);
      }
      for (const [rel, content] of before) {
        if (allowed(rel)) continue;
        expect(after.get(rel), rel).toBe(content);
      }
      expect(after.has(".claude/commands/agent-kit.md")).toBe(false);
    });

    it("is idempotent and preserves a hand-edited adapter", async () => {
      const root = await fixture();
      await addSource(root, "run-plan");
      await runUpdate(root, true);
      const file = path.join(root, ".claude/commands/run-plan.md");
      await writeFile(file, "my own adapter\n", "utf8");
      const out = await runUpdate(root, true);
      expect(out).toContain("1 preserved (customized)");
      expect(await readFile(file, "utf8")).toBe("my own adapter\n");
    });

    it("--no-claude never writes adapters", async () => {
      const root = await fixture();
      await addSource(root, "run-plan");
      await runUpdate(root, false);
      await expect(
        readFile(path.join(root, ".claude/commands/run-plan.md"), "utf8"),
      ).rejects.toThrow();
    });

    it("symlinked adapter target outside the project -> exit 1, target untouched", async () => {
      const root = await fixture();
      await addSource(root, "run-plan");
      const outside = await makeTempDir("ak-update-claude-outside-");
      const target = path.join(outside, "run-plan.md");
      await writeFile(target, "outside\n", "utf8");
      await mkdir(path.join(root, ".claude", "commands"), { recursive: true });
      await symlink(target, path.join(root, ".claude/commands/run-plan.md"));
      const errors: string[] = [];
      vi.spyOn(console, "error").mockImplementation((...p: unknown[]) => {
        errors.push(p.map(String).join(" "));
      });
      const out = await runUpdate(root, true);
      expect(process.exitCode).toBe(1);
      expect(out).not.toContain("Update complete");
      expect(errors.join("\n")).toContain(".claude/commands/run-plan.md");
      expect(await readFile(target, "utf8")).toBe("outside\n");
    });
  });

  describe("without a flag: Claude Code detection", () => {
    async function kitRepo(): Promise<string> {
      const root = await fixture();
      await mkdir(path.join(root, ".cursor", "commands"), { recursive: true });
      await writeFile(
        path.join(root, ".cursor/commands/run-plan.md"),
        "---\nname: run-plan\ndescription: run-plan command\n---\n",
        "utf8",
      );
      return root;
    }
    const adapter = (root: string) =>
      readFile(path.join(root, ".claude/commands/run-plan.md"), "utf8");

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("writes hooks and adapters when the project uses Claude Code", async () => {
      vi.stubEnv("PATH", "");
      const root = await kitRepo();
      await mkdir(path.join(root, ".claude"), { recursive: true });
      await writeFile(path.join(root, ".claude/settings.local.json"), "{}\n", "utf8");
      const info = vi.spyOn(logger, "info");

      const out = await runUpdate(root, "detect");

      expect(info.mock.calls.flat().join("\n")).toContain("found .claude/settings.local.json");
      expect(out).toContain("Claude command adapters: 1 written");
      expect(await adapter(root)).toContain(".cursor/commands/run-plan.md");
      expect(await readFile(path.join(root, SETTINGS), "utf8")).toContain("hook session-start");
    });

    it("leaves a Cursor-only project exactly as --no-claude does", async () => {
      vi.stubEnv("PATH", "");
      const root = await kitRepo();
      const info = vi.spyOn(logger, "info");
      const out = await runUpdate(root, "detect");
      expect(info.mock.calls.flat().join("\n")).not.toContain("Claude");
      expect(out).not.toContain("Claude");
      await expect(readdir(path.join(root, ".claude"))).rejects.toThrow();
    });

    const MANIFEST = ".cursor/agent-kit.json";
    const recorded = async (root: string) =>
      JSON.parse(await readFile(path.join(root, MANIFEST), "utf8")).harnesses;

    it("records the list once and then follows it instead of detection", async () => {
      vi.stubEnv("PATH", "");
      const root = await kitRepo();
      await runUpdate(root, "detect");
      expect(await recorded(root)).toEqual([]);

      await mkdir(path.join(root, ".claude"), { recursive: true });
      await writeFile(path.join(root, ".claude/settings.local.json"), "{}\n", "utf8");
      const info = vi.spyOn(logger, "info");
      const out = await runUpdate(root, "detect");
      const lines = info.mock.calls.flat().filter((line) => String(line).includes("Claude Code"));
      expect(lines).toEqual([
        "Claude Code detected (found .claude/settings.local.json), but it is not in the harness list: nothing was written. Use --claude to add Claude Code.",
      ]);
      expect(out).not.toMatch(/Claude (settings|command adapters)/);
      expect(await readdir(path.join(root, ".claude"))).toEqual(["settings.local.json"]);
      expect(await recorded(root)).toEqual([]);

      await runUpdate(root, true);
      expect(await recorded(root)).toEqual(["claude"]);
      const before = await adapter(root);
      await runUpdate(root, false);
      expect(await recorded(root)).toEqual([]);
      expect(await adapter(root)).toBe(before);
    });

    it("writes a recorded harness that nothing on the machine shows", async () => {
      vi.stubEnv("PATH", "");
      const root = await kitRepo();
      const file = path.join(root, MANIFEST);
      const manifest = JSON.parse(await readFile(file, "utf8"));
      await writeFile(file, JSON.stringify({ ...manifest, harnesses: ["later", "claude"] }));
      await runUpdate(root, "detect");
      expect(await adapter(root)).toContain(".cursor/commands/run-plan.md");
      expect(await recorded(root)).toEqual(["claude", "later"]);
    });

    it("--check records nothing", async () => {
      vi.stubEnv("PATH", "");
      const root = await kitRepo();
      const before = await readFile(path.join(root, MANIFEST), "utf8");
      await runUpdate(root, "detect", { check: true, registry: REPO_ROOT });
      expect(await readFile(path.join(root, MANIFEST), "utf8")).toBe(before);
    });

    it("skipFieldOnlyManifest leaves a current repository as it is, unless a flag names the list", async () => {
      vi.stubEnv("PATH", "");
      const root = await kitRepo();
      vi.spyOn(console, "log").mockImplementation(() => {});
      const apply = (options: Parameters<typeof applyUpdateAtRoot>[1]) =>
        applyUpdateAtRoot(root, { registry: REPO_ROOT, skipFieldOnlyManifest: true, ...options });
      await runUpdate(root, "detect");
      const { harnesses: _harnesses, ...old } = JSON.parse(
        await readFile(path.join(root, MANIFEST), "utf8"),
      );
      const file = path.join(root, MANIFEST);
      const body = `${JSON.stringify(old, null, 2)}\n`;
      await writeFile(file, body, "utf8");
      await apply({});
      expect(await readFile(file, "utf8")).toBe(body);

      // An older version is restamped anyway, so the field goes with it.
      await writeFile(file, body.replace(KIT_VERSION, "6.0.0"), "utf8");
      await apply({});
      expect(await recorded(root)).toEqual([]);

      await writeFile(file, body, "utf8");
      await apply({ claude: false });
      expect(await recorded(root)).toEqual([]);
    });

    it("warns and still updates when .claude/ leaves the project", async () => {
      vi.stubEnv("PATH", "");
      const root = await kitRepo();
      const outside = await makeTempDir("ak-update-claude-outside-");
      await writeFile(path.join(outside, "settings.json"), "{}\n", "utf8");
      await symlink(outside, path.join(root, ".claude"));
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const before = process.exitCode;

      await runUpdate(root, "detect");

      expect(warn.mock.calls.flat().join("\n")).toContain(
        "is a symlink or resolves outside the project",
      );
      expect(process.exitCode).toBe(before);
      expect(await readdir(outside)).toEqual(["settings.json"]);
      expect(await readFile(path.join(outside, "settings.json"), "utf8")).toBe("{}\n");

      // Once recorded it is still a warning, as it was before the list existed.
      expect(await recorded(root)).toEqual(["claude"]);
      await runUpdate(root, "detect");
      expect(process.exitCode).toBe(before);
      expect(await readdir(outside)).toEqual(["settings.json"]);
    });
  });

  it("plan-loop never invokes `update --claude`", async () => {
    const dir = path.resolve(import.meta.dirname, "../plan-loop");
    const files = (await readdir(dir, { recursive: true })).filter((f) => /\.[mc]?[jt]s$/.test(f));
    for (const f of files) {
      const text = await readFile(path.join(dir, f), "utf8");
      expect(text, f).not.toMatch(/update\s+--claude/);
    }
  });
});

describe("update: the Commit messages section of CLAUDE.md", { timeout: 30_000 }, () => {
  const previous = renderClaudeMd().replace(
    "## Non-goals",
    `${SHIPPED_COMMIT_SECTION}\n\n## Non-goals`,
  );
  const read = (root: string) => readFile(path.join(root, "CLAUDE.md"), "utf8");
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["--no-claude", false],
    ["--claude", true],
    ["detection", "detect"],
  ] as const)("survives update unchanged (%s)", async (_name, claude) => {
    const root = await fixture();
    await writeFile(path.join(root, "CLAUDE.md"), previous, "utf8");
    const info = vi.spyOn(logger, "info").mockImplementation(() => {});
    await runUpdate(root, claude);
    expect(await read(root)).toBe(previous);
    expect(info.mock.calls.flat().join("\n")).not.toContain("Commit messages");
  });

  it("is never touched when CLAUDE.md is L3 protected and the flag is absent", async () => {
    const root = await fixture(["CLAUDE.md"]);
    await writeFile(path.join(root, "CLAUDE.md"), previous, "utf8");
    await runUpdate(root, false);
    await runUpdate(root, true);
    expect(await read(root)).toBe(previous);
  });

  it("is removed only with --remove-claude-commit-section, protected listing included", async () => {
    const root = await fixture(["CLAUDE.md"]);
    await writeFile(path.join(root, "CLAUDE.md"), previous, "utf8");
    const info = vi.spyOn(logger, "info").mockImplementation(() => {});
    await runUpdate(root, false, { "remove-claude-commit-section": true });
    expect(await read(root)).toBe(renderClaudeMd());
    expect(info.mock.calls.flat().join("\n")).toContain('removed the "Commit messages" section');
  });

  it("stays when the manifest overrides CLAUDE.md, even with the flag", async () => {
    const root = await fixture();
    const manifest = path.join(root, ".cursor", "agent-kit.json");
    const body = JSON.parse(await readFile(manifest, "utf8"));
    await writeFile(manifest, JSON.stringify({ ...body, overrides: [{ path: "CLAUDE.md" }] }));
    await writeFile(path.join(root, "CLAUDE.md"), previous, "utf8");
    const info = vi.spyOn(logger, "info").mockImplementation(() => {});
    await runUpdate(root, false, { "remove-claude-commit-section": true });
    expect(await read(root)).toBe(previous);
    expect(info.mock.calls.flat().join("\n")).toContain("the manifest overrides CLAUDE.md");
  });
});

describe("update --claude-statusline", { timeout: 30_000 }, () => {
  const KIT = { type: "command", command: "agent-kit statusline", refreshInterval: 5 };
  async function apply(root: string, opts: { claude?: boolean; claudeStatusline?: boolean }) {
    const user = path.join(await makeTempDir("ak-update-statusline-home-"), "settings.json");
    const out: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...p: unknown[]) => {
      out.push(p.map(String).join(" "));
    });
    try {
      const result = await applyUpdateAtRoot(root, {
        registry: REPO_ROOT,
        userClaudeSettingsPath: user,
        ...opts,
      });
      return { result, out: out.join("\n") };
    } finally {
      spy.mockRestore();
    }
  }
  const settings = async (root: string) =>
    JSON.parse(await readFile(path.join(root, SETTINGS), "utf8"));

  it("writes the statusLine only with the flag, never from --claude", async () => {
    const root = await fixture();
    await apply(root, { claude: true });
    expect((await settings(root)).statusLine).toBeUndefined();
    const { result } = await apply(root, { claude: false, claudeStatusline: true });
    expect((await settings(root)).statusLine).toEqual(KIT);
    expect(result.status === "applied" && result.claudeWritten).toEqual([SETTINGS, LEDGER]);
    const ledger = JSON.parse(await readFile(path.join(root, LEDGER), "utf8"));
    expect(ledger.statusLineWritten).toEqual(["agent-kit statusline"]);
    // A later hook-path write keeps the ledger field and the statusLine.
    await apply(root, { claude: true });
    expect((await settings(root)).statusLine).toEqual(KIT);
    expect(JSON.parse(await readFile(path.join(root, LEDGER), "utf8")).statusLineWritten).toEqual([
      "agent-kit statusline",
    ]);
  });

  it("leaves an operator statusLine alone and prints the chain hint", async () => {
    const root = await fixture();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    const own = { statusLine: { type: "command", command: "~/bin/line.sh" } };
    await writeFile(path.join(root, SETTINGS), JSON.stringify(own), "utf8");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      await apply(root, { claude: false, claudeStatusline: true });
      expect(warn.mock.calls.flat().join("\n")).toContain("already sets statusLine");
    } finally {
      warn.mockRestore();
    }
    expect(await settings(root)).toEqual(own);
  });

  it("without the flag only reports a drifted kit statusLine", async () => {
    const root = await fixture();
    await mkdir(path.join(root, ".claude"), { recursive: true });
    const drifted = { statusLine: { ...KIT, refreshInterval: 60 } };
    await writeFile(path.join(root, SETTINGS), JSON.stringify(drifted), "utf8");
    const { out } = await apply(root, { claude: false });
    expect(out).toContain("Claude statusLine drift");
    expect(await settings(root)).toEqual(drifted);
  });
});
