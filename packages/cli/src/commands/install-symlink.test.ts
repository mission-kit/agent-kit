import { access, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SkippedSymlinkError } from "../lifecycle/report.js";
import { READINESS_SNAPSHOT_RELATIVE_PATH } from "../scanner/snapshot.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { InstallDeclinedError, installCommand, performInstall } from "./install.js";

// A prompt in a --yes or --dry-run run would hang CI and headless ticks: fail loud instead.
const promptSpy = vi.hoisted(() => vi.fn());
vi.mock("@clack/prompts", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@clack/prompts")>();
  return {
    ...mod,
    confirm: (...args: unknown[]) => {
      promptSpy(...args);
      throw new Error("unexpected prompt");
    },
  };
});

// The npm "behind" check is network-bound and irrelevant here.
vi.mock("../lifecycle/check-updates.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../lifecycle/check-updates.js")>();
  return { ...mod, warnIfRunningCliBehindNpm: async () => ({ status: "skipped" }) };
});

// Real L0 + personalization against the repo's own registry, into a Node
// consumer whose .cursor/skills/community (where personalization installs
// cursor-skills-node) is a symlink to a shared dir outside the project.
const KIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

async function makeConsumer(): Promise<string> {
  const consumer = await makeTempDir("ak-install-symlink-c-");
  const shared = await makeTempDir("ak-install-symlink-shared-");
  await writeFile(
    path.join(consumer, "package.json"),
    JSON.stringify({ packageManager: "npm@10.0.0", scripts: { test: "vitest run" } }),
  );
  await writeFile(path.join(consumer, "package-lock.json"), "{}");
  await mkdir(path.join(consumer, ".cursor", "skills"), { recursive: true });
  await symlink(shared, path.join(consumer, ".cursor", "skills", "community"));
  return consumer;
}

async function expectConsistentManifest(consumer: string): Promise<void> {
  // The personalization save ran without the skipped skill; snapshot written.
  const saved = JSON.parse(
    await readFile(path.join(consumer, ".cursor", "agent-kit.json"), "utf8"),
  );
  expect(saved.skills ?? []).not.toContain("cursor-skills-node");
  expect(saved.personalization).toMatchObject({ origin: "repository-profile" });
  await expect(
    access(path.join(consumer, READINESS_SNAPSHOT_RELATIVE_PATH)),
  ).resolves.toBeUndefined();
}

describe("performInstall with a symlinked personalization skills dir", () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  it("fails loud and does not record the skipped skill in the manifest", async () => {
    const consumer = await makeConsumer();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    let caught: unknown;
    try {
      await performInstall({ cwd: consumer, registry: KIT_ROOT });
    } catch (err) {
      caught = err;
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }

    expect(caught).toBeInstanceOf(SkippedSymlinkError);
    const err = caught as SkippedSymlinkError;
    expect(err.message).toContain("resolve outside the project (symlink)");
    expect(err.message).toContain(".cursor/skills/community/cursor-skills-node/");
    expect(err.message).toContain("Manifest saved without: cursor-skills-node");
    expect(err.message).not.toContain("version left unchanged");
    expect(err.stats.skippedSymlink).toEqual(
      expect.arrayContaining([
        expect.stringContaining(".cursor/skills/community/cursor-skills-node/"),
      ]),
    );
    await expectConsistentManifest(consumer);
  }, 60_000);

  it("install command exits 1 and names the skipped path", async () => {
    const consumer = await makeConsumer();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let printed = "";
    try {
      await (
        installCommand.run as unknown as (ctx: { args: Record<string, unknown> }) => Promise<void>
      )({
        args: {
          _: [],
          cwd: consumer,
          yes: true,
          "force-root": true,
          registry: KIT_ROOT,
          refresh: false,
          claude: false,
        },
      });
      printed = errorSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }

    expect(process.exitCode).toBe(1);
    expect(printed).toContain(".cursor/skills/community/cursor-skills-node/");
    expect(printed).not.toContain("version left unchanged");
    await expectConsistentManifest(consumer);
  }, 60_000);
});

describe("performInstall --claude with a symlinked .claude/settings.json", () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  it("fails loud, names the path, and leaves the outside file unchanged", async () => {
    const consumer = await makeTempDir("ak-install-claude-link-c-");
    const outside = await makeTempDir("ak-install-claude-link-out-");
    const target = path.join(outside, "settings.json");
    await writeFile(target, '{"keep":true}\n', "utf8");
    await writeFile(
      path.join(consumer, "package.json"),
      JSON.stringify({ packageManager: "npm@10.0.0", scripts: { test: "vitest run" } }),
    );
    await writeFile(path.join(consumer, "package-lock.json"), "{}");
    await mkdir(path.join(consumer, ".claude"), { recursive: true });
    await symlink(target, path.join(consumer, ".claude", "settings.json"));

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    let caught: unknown;
    try {
      await performInstall({ cwd: consumer, registry: KIT_ROOT, harnesses: ["claude"] });
    } catch (err) {
      caught = err;
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }

    expect(caught).toBeInstanceOf(SkippedSymlinkError);
    expect((caught as SkippedSymlinkError).stats.skippedSymlink).toContain(".claude/settings.json");
    expect(await readFile(target, "utf8")).toBe('{"keep":true}\n');
  }, 60_000);
});

describe("performInstall Claude command adapter hint (#92)", () => {
  async function plainConsumer(): Promise<string> {
    const consumer = await makeTempDir("ak-install-hint-");
    await writeFile(
      path.join(consumer, "package.json"),
      JSON.stringify({ packageManager: "npm@10.0.0", scripts: { test: "vitest run" } }),
    );
    await writeFile(path.join(consumer, "package-lock.json"), "{}");
    return consumer;
  }

  it("plain install leaves only agent-kit.md and returns one hint naming update --claude", async () => {
    const consumer = await plainConsumer();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await performInstall({ cwd: consumer, registry: KIT_ROOT });
    expect(result.claudeAdapterHint).toContain("agent-kit update --claude");
    await expect(
      access(path.join(consumer, ".claude", "commands", "agent-kit.md")),
    ).resolves.toBeUndefined();
    await expect(
      access(path.join(consumer, ".claude", "commands", "run-plan.md")),
    ).rejects.toThrow();
  });

  it("install --claude generates adapters and returns no hint", async () => {
    const consumer = await plainConsumer();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await performInstall({
      cwd: consumer,
      registry: KIT_ROOT,
      harnesses: ["claude"],
    });
    expect(result.claudeAdapterHint).toBeUndefined();
    await expect(
      access(path.join(consumer, ".claude", "commands", "run-plan.md")),
    ).resolves.toBeUndefined();
  });
});

describe("performInstall confirmWrites", () => {
  it("writes nothing when the preview is declined", async () => {
    const consumer = await makeTempDir("ak-install-decline-");
    let seen: unknown;
    await expect(
      performInstall({
        cwd: consumer,
        registry: KIT_ROOT,
        confirmWrites: async (preview) => {
          seen = preview;
          return false;
        },
      }),
    ).rejects.toBeInstanceOf(InstallDeclinedError);
    expect(seen).toMatchObject({ projectRoot: consumer });
    await expect(access(path.join(consumer, ".cursor"))).rejects.toThrow();
    await expect(access(path.join(consumer, "AGENTS.md"))).rejects.toThrow();
    await rm(consumer, { recursive: true, force: true });
  });
});

describe("install command preview gating", () => {
  const run = installCommand.run as unknown as (ctx: {
    args: Record<string, unknown>;
  }) => Promise<void>;
  const baseArgs = (cwd: string) => ({
    _: [],
    cwd,
    "force-root": true,
    registry: KIT_ROOT,
    refresh: false,
    claude: false,
  });

  afterEach(() => {
    process.exitCode = undefined;
    promptSpy.mockClear();
  });

  it("--dry-run prints the preview, writes nothing and never prompts", async () => {
    const consumer = await makeTempDir("ak-install-dry-");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await run({ args: { ...baseArgs(consumer), yes: true, "dry-run": true } });
      const printed = logSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
      expect(printed).toContain("Agent Kit will write into");
      expect(promptSpy).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
      await expect(access(path.join(consumer, ".cursor"))).rejects.toThrow();
    } finally {
      logSpy.mockRestore();
      await rm(consumer, { recursive: true, force: true });
    }
  });

  it("--yes writes without a preview prompt", async () => {
    const consumer = await makeTempDir("ak-install-yes-");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await run({ args: { ...baseArgs(consumer), yes: true } });
      expect(promptSpy).not.toHaveBeenCalled();
      await expect(
        access(path.join(consumer, ".cursor", "agent-kit.json")),
      ).resolves.toBeUndefined();
    } finally {
      logSpy.mockRestore();
      await rm(consumer, { recursive: true, force: true });
    }
  });
});
