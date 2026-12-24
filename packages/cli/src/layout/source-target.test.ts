/**
 * The places that compare a registry source with an install target, a manifest or ledger key,
 * or a protected glob. With both roots at `.cursor` a mix-up of the two passes unseen, so each
 * case runs at `.missionkit` too (ADR 2026-12-22_neutral-layout-missionkit-folder, 4g).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentKitManifest } from "../manifest/types.js";
import type { PackMember } from "../registry/install.js";
import {
  FIXTURE_PACK_ID,
  fixtureContent,
  listTree,
  makeFixtureRegistry,
} from "../test-support/fixture-registry.js";
import { importAtKitRoot, TESTED_KIT_ROOTS } from "../test-support/kit-root.js";
import { makeTempDir } from "../test-support/temp-dir.js";

const SOURCE = ".cursor";

const loadAt = (target: string) =>
  importAtKitRoot(target, async () => ({
    ...(await import("../generator/claude-command-adapters.js")),
    ...(await import("../generator/claude-permissions.js")),
    ...(await import("../generator/claude-session-start-hook.js")),
    ...(await import("../lifecycle/commands-catalog.js")),
    ...(await import("../lifecycle/contribute.js")),
    ...(await import("../lifecycle/contribute-gate.js")),
    ...(await import("../lifecycle/diff.js")),
    ...(await import("../lifecycle/install-preview.js")),
    ...(await import("../lifecycle/l0.js")),
    ...(await import("../lifecycle/overlay.js")),
    ...(await import("../lifecycle/protected.js")),
    ...(await import("../lifecycle/refresh-known-hashes.js")),
    ...(await import("../lifecycle/retired.js")),
    ...(await import("../lifecycle/sync.js")),
    ...(await import("../registry/install.js")),
    ...(await import("../registry/paths.js")),
  }));

async function put(root: string, rel: string, text: string): Promise<void> {
  await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await writeFile(path.join(root, rel), text);
}

const read = (root: string, rel: string) => readFile(path.join(root, rel), "utf8");

describe.each(TESTED_KIT_ROOTS)("source and target with the target root %s", (target) => {
  it("maps each L0 source to the target root and back", async () => {
    const cli = await loadAt(target);
    for (const a of cli.L0_ARTIFACTS) {
      expect(a.target.startsWith(`${target}/`) || !a.source.startsWith(`${SOURCE}/`)).toBe(true);
      if (a.source.startsWith("registry/")) continue;
      expect(a.target).toBe(a.source.replace(/^\.cursor\//, `${target}/`));
      expect(cli.registrySourceOf(a.target)).toBe(a.source);
    }
    expect(cli.installTargetOf(".cursor/unnamed/x.md")).toBe(`${target}/unnamed/x.md`);
    expect(cli.installTargetOf(".cursorrules")).toBe(".cursorrules");
    expect(cli.installTargetOf(".cursor/hooks.json.bak")).toBe(`${target}/hooks.json.bak`);
  });

  it("maps pack members whose data names the source root, and leaves the data alone", async () => {
    const { packMemberTargets } = await loadAt(target);
    const member = (kind: PackMember["kind"], source: string): PackMember => ({
      kind,
      id: "x",
      source,
    });
    for (const [kind, rel] of [
      ["rule", "rules/x.mdc"],
      ["agent", "agents/x.md"],
      ["command", "commands/x.md"],
      ["hook", "hooks/pre-commit/x.sh"],
    ] as const) {
      expect(packMemberTargets(member(kind, `${SOURCE}/${rel}`))).toEqual({
        sourceRel: `${SOURCE}/${rel}`,
        targetRel: `${target}/${rel}`,
      });
    }
    expect(packMemberTargets(member("hook", "registry/packs/p/hooks/x.sh")).targetRel).toBe(
      `${target}/hooks/x.sh`,
    );
  });

  it("knows the kit's commands by their source", async () => {
    const { commandLayer, KIT_COMMAND_IDS, NON_L0_KIT_COMMAND_IDS } = await loadAt(target);
    expect(commandLayer("run-plan")).toBe("kit");
    expect(commandLayer("mine")).toBe("project");
    expect(KIT_COMMAND_IDS.size).toBeGreaterThan(NON_L0_KIT_COMMAND_IDS.size + 20);
  });

  it("keeps edited, protected and user files on sync, with ledger keys at the target", async () => {
    const cli = await loadAt(target);
    const registry = await makeFixtureRegistry(cli.L0_ARTIFACTS.map((a) => a.source));
    const root = await makeTempDir("ak-source-target-");
    const command = (name: string) => `${target}/commands/${name}.md`;
    const manifest: AgentKitManifest = {
      schemaVersion: 1,
      version: "0.0.0",
      packs: [FIXTURE_PACK_ID],
      protected: [command("qa")],
    };
    await put(root, command("qa"), "protected body\n");
    await put(root, `${target}/context/config.json`, "{}\n");
    await cli.syncFromManifest(registry.root, root, manifest);
    await put(root, command("run-plan"), "edited body\n");
    await put(root, command("mine"), "user body\n");
    // A new kit version: the unedited files refresh from the source root.
    for (const name of ["run-plan", "handoff", "qa"]) {
      await put(registry.root, `${SOURCE}/commands/${name}.md`, `new ${name}\n`);
    }

    const stats = await cli.syncFromManifest(registry.root, root, manifest);
    expect(stats.missing).toEqual([]);
    expect(stats.written).toEqual([command("handoff")]);
    expect(stats.preservedCustomized).toEqual([command("run-plan")]);
    expect(stats.skippedProtected).toEqual([command("qa")]);
    expect(await read(root, command("run-plan"))).toBe("edited body\n");
    expect(await read(root, command("mine"))).toBe("user body\n");
    expect(await read(root, command("qa"))).toBe("protected body\n");

    const ledger = await cli.loadManagedHashLedger(root);
    expect(Object.keys(ledger.hashes)).toContain(command("handoff"));
    expect(Object.keys(ledger.hashes).filter((key) => !key.startsWith(`${target}/`))).toEqual([]);
    const tree = await listTree(root);
    expect(tree.filter((rel) => target !== SOURCE && rel.startsWith(`${SOURCE}/`))).toEqual([]);

    const status = new Map(
      (await cli.diffAgainstRegistry(registry.root, root, manifest)).map((e) => [e.path, e.status]),
    );
    expect(status.get(command("run-plan"))).toBe("drift");
    expect(status.get(command("handoff"))).toBe("match");
    expect(status.get(command("qa"))).toBe("protected");

    const plan = await cli.planContribute({
      registryRoot: registry.root,
      projectRoot: root,
      manifest,
    });
    expect(plan.accepted).toMatchObject([
      { projectPath: command("run-plan"), registryPath: `${SOURCE}/commands/run-plan.md` },
      { projectPath: command("qa"), registryPath: `${SOURCE}/commands/qa.md` },
    ]);
  });

  it("proposes a new file at its registry source and blocks session paths", async () => {
    const cli = await loadAt(target);
    const registry = await makeFixtureRegistry([]);
    const root = await makeTempDir("ak-source-target-contribute-");
    const added = ["rules/n.mdc", "commands/n.md", "agents/n.md", "hooks/agent/n.sh"];
    for (const rel of added) await put(root, `${target}/${rel}`, "new\n");
    await put(root, `${target}/skills/core/n/SKILL.md`, "new\n");
    const plan = await cli.planContribute({
      registryRoot: registry.root,
      projectRoot: root,
      manifest: { schemaVersion: 1, version: "0.0.0" },
      extraPaths: [...added, "skills/core/n/SKILL.md"].map((rel) => `${target}/${rel}`),
      includeDrift: false,
    });
    expect(plan.rejected).toEqual([]);
    expect(plan.accepted.map((c) => c.registryPath)).toEqual([
      ...added.map((rel) => `${SOURCE}/${rel}`),
      "registry/skills/core/n/SKILL.md",
    ]);

    for (const rel of ["HANDOFF.md", "handoff.md", "plans/a.md", "memory/a.md", "context/a.json"]) {
      expect(cli.gateContributePath(`${target}/${rel}`), rel).toHaveLength(1);
    }
    expect(cli.gateContributePath(`${target}/HANDOFF.md.txt`)).toEqual([]);
    expect(cli.gateContributePath(`x${target.slice(1)}/plans/a.md`)).toEqual([]);
  });

  it("takes overlay hashes from the source of each overlay target", async () => {
    const cli = await loadAt(target);
    const root = await makeTempDir("ak-source-target-hashes-");
    const sources = cli.L0_ARTIFACTS.map((a) => a.source);
    for (const source of sources) await put(root, source, fixtureContent(source));
    await put(root, "registry/registry.json", "{}");
    const hashed = (await cli.collectExpectedHashes(root)).map((h) => h.source);
    expect(hashed).toEqual(
      sources.filter((s) => /^\.cursor\/(?:agents|skills|commands|hooks|scripts)\//.test(s)),
    );
    expect(cli.isConsumerOverlayPath(`${target}/hooks/agent/x.sh`)).toBe(true);
    expect(cli.isConsumerOverlayPath(`${target}/hooks.json`)).toBe(false);
  });

  it("expands the old blanket context glob to the session globs of the target", async () => {
    const { isProtectedPath, normalizeProtectedGlobs } = await loadAt(target);
    const globs = normalizeProtectedGlobs([`${target}/context/**`]);
    expect(globs).toEqual([
      `${target}/context/config.json`,
      `${target}/context/current/**`,
      `${target}/context/backups/**`,
    ]);
    expect(isProtectedPath(`${target}/context/templates/plan.md`, globs)).toBe(false);
  });

  it("counts kit files by target in the install preview", async () => {
    const cli = await loadAt(target);
    const preview = await cli.buildInstallPreview({
      projectRoot: "/x",
      targets: cli.L0_ARTIFACTS.map((a) => a.target),
      existsImpl: async () => false,
    });
    expect(preview.cursorTotal).toBe(
      cli.L0_ARTIFACTS.filter((a) => a.target.startsWith(`${target}/`)).length,
    );
    expect(preview.root.map((entry) => entry.path)).not.toContain(`${target}/`);
    expect(cli.cursorArea(`${target}/hooks.json`)).toBe("hooks");
    expect(cli.formatInstallPreview(preview)[1]).toContain(`plus ${target}/agent-kit.json`);
  });

  it("points the Claude Code hooks, deny rows and adapters at the target", async () => {
    const cli = await loadAt(target);
    expect(cli.HEADLESS_DENY_RULES).toEqual(
      expect.arrayContaining([`Edit(${target}/hooks/**)`, `Write(${target}/hooks/**)`]),
    );
    const resolver = `. "\${CLAUDE_PROJECT_DIR}/${target}/hooks/agent/resolve-agent-kit.sh"`;
    expect(cli.L0_ARTIFACTS.map((a) => a.target)).toContain(cli.RESOLVE_AGENT_KIT_REL);
    expect(cli.buildSessionStartHookCommand()).toContain(resolver);
    expect(cli.buildGuardShellHookCommand()).toContain(resolver);
    expect(cli.renderClaudeCommandAdapter({ name: "qa", description: "QA" })).toContain(
      `Read \`${target}/commands/qa.md\` now`,
    );
  });

  it("retires files at the paths the kit used to install, whatever the target", async () => {
    const cli = await loadAt(target);
    const root = await makeTempDir("ak-source-target-retired-");
    const [file] = cli.RETIRED_MANAGED_FILES;
    if (!file) throw new Error("no retired file");
    await put(root, file.path, "old kit body\n");
    const ledger = {
      schemaVersion: 1 as const,
      hashes: { [file.path]: cli.contentHash("old kit body\n") },
    };
    expect(await cli.retireManagedFiles(root, [], ledger, [file])).toEqual([
      { path: `${SOURCE}/rules/cursor-skills-groovy.mdc`, outcome: "removed" },
    ]);
    expect(ledger.hashes).toEqual({});
  });
});

it("follows a kit folder that changes depth, by its most specific key", async () => {
  const MODULE = "../../../../dashboard/lib/kit-paths.mjs";
  vi.resetModules();
  vi.doMock(MODULE, async (importOriginal) => {
    const original =
      await importOriginal<typeof import("../../../../dashboard/lib/kit-paths.mjs")>();
    const layout = original.kitLayout({ target: ".missionkit" });
    const kit = { ...layout.KIT_PATHS.kit, templates: ".missionkit/templates" };
    return { ...original, ...layout, KIT_PATHS: { ...layout.KIT_PATHS, kit } };
  });
  try {
    const { installTargetOf, registrySourceOf } = await import("../registry/paths.js");
    const source = ".cursor/context/templates/plan.md";
    expect(installTargetOf(source)).toBe(".missionkit/templates/plan.md");
    expect(registrySourceOf(".missionkit/templates/plan.md")).toBe(source);
    expect(installTargetOf(".cursor/context/config.example.json")).toBe(
      ".missionkit/context/config.example.json",
    );
  } finally {
    vi.doUnmock(MODULE);
    vi.resetModules();
  }
});
