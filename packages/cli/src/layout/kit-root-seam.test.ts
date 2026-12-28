/**
 * install, update, doctor and the runner state with the target root at `.cursor` and at
 * `.missionkit` (ADR 2026-12-22_neutral-layout-missionkit-folder, 4g).
 *
 * Code that does not use the path module yet still writes under `.cursor/` when the target
 * is `.missionkit`. PENDING names all of it. The lists are exact: migrating a caller makes
 * this test fail until its line is removed, and v6 needs them empty except for lines that
 * mean the user's own `.cursor`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { kitPathAt } from "../migrate/mapping.js";
import {
  FIXTURE_PACK_ID,
  fixtureContent,
  listTree,
  makeFixtureRegistry,
} from "../test-support/fixture-registry.js";
import { importAtKitRoot, TESTED_KIT_ROOTS } from "../test-support/kit-root.js";
import { makeTempDir } from "../test-support/temp-dir.js";

const PENDING = {
  /** Keys of KIT_PATHS whose files still land in `.cursor/`. */
  paths: [] as string[],
  /**
   * Generated files whose text names `.cursor/`; `<kit>` is either kit folder. This one is
   * permanent: the report names the home-level `~/.cursor` of old installs.
   */
  text: ["<kit>/local/install-health.json"],
};

function loadAt(target: string) {
  return importAtKitRoot(target, async () => ({
    ...(await import("../commands/install.js")),
    ...(await import("../commands/update.js")),
    ...(await import("../commands/doctor.js")),
    ...(await import("../lifecycle/l0.js")),
    ...(await import("../lifecycle/version.js")),
    ...(await import("../../../../dashboard/lib/kit-paths.mjs")),
  }));
}

/** `kit.commands`, `local.readiness`: the most specific key of `paths` that holds `rel`. */
function keyOf(paths: object, rel: string): string {
  let best = { key: `(no key) ${rel}`, length: 0 };
  for (const [group, entries] of Object.entries(paths)) {
    for (const [name, value] of Object.entries(entries as Record<string, string>)) {
      if ((rel === value || rel.startsWith(`${value}/`)) && value.length > best.length) {
        best = { key: `${group}.${name}`, length: value.length };
      }
    }
  }
  return best.key;
}

describe.each(TESTED_KIT_ROOTS)("target root %s", (target) => {
  const other = TESTED_KIT_ROOTS.find((root) => root !== target) as string;

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("installs, updates and passes the manifest checks of doctor", async () => {
    const cli = await loadAt(target);
    expect(cli.KIT_DIR).toBe(target);
    expect(cli.KIT_SOURCE_DIR).toBe(".cursor");

    const registry = await makeFixtureRegistry(cli.L0_ARTIFACTS.map((a) => a.source));
    const root = await makeTempDir("ak-kit-root-");
    const home = await makeTempDir("ak-kit-root-home-");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });

    const installed = await cli.performInstall({
      cwd: root,
      registry: registry.root,
      pack: FIXTURE_PACK_ID,
      harnesses: ["claude"],
    });
    const manifestRel = kitPathAt(target, "agent-kit.json");
    expect(installed.manifestPath).toBe(manifestRel);
    const manifest = JSON.parse(await readFile(path.join(root, manifestRel), "utf8"));
    expect(manifest.protected).toEqual(
      expect.arrayContaining([
        `${target}/HANDOFF.md`,
        `${target}/plans/**`,
        `${target}/memory/**`,
        kitPathAt(target, "context/config.json"),
      ]),
    );

    // `no-manifest` here would mean update looks in another folder than install wrote.
    const updated = await cli.applyUpdateAtRoot(root, { registry: registry.root, claude: true });
    expect(updated).toMatchObject({ status: "applied", fromVersion: cli.KIT_VERSION });
    if (updated.status !== "applied") throw new Error("unreachable");
    expect(updated.stats.missing).toEqual([]);

    // Without the manifest this check reads "No .cursor/agent-kit.json in this repo".
    const doctor = await cli.runDoctor(root, { installHealth: { homeDir: home } });
    const pin = doctor.install.checks.find((c) => c.id === "registry-pin");
    expect(pin?.detail).toBe("No registry.ref pin");

    const tree = await listTree(root);
    const stray = tree.filter((rel) => rel.startsWith(`${other}/`));
    const copies = new Set(registry.sources.map(fixtureContent));
    const naming: string[] = [];
    for (const rel of tree) {
      const text = await readFile(path.join(root, rel), "utf8");
      if (!copies.has(text) && text.includes(`${other}/`)) {
        const kitRoot = TESTED_KIT_ROOTS.find((r) => rel.startsWith(`${r}/`));
        naming.push(
          kitRoot
            ? `<kit>${rel.slice(kitRoot.length)}`
            : rel.replace(/^\.claude\/commands\/.*/, ".claude/commands/*"),
        );
      }
    }
    const otherPaths = cli.kitLayout({ target: other }).KIT_PATHS;
    expect({
      paths: [...new Set(stray.map((rel) => keyOf(otherPaths, rel)))].sort(),
      text: [...new Set(naming)].sort(),
    }).toEqual(target === ".cursor" ? { paths: [], text: [] } : PENDING);
  });

  it("keeps the runner state, the plan inventory and the hook check in the kit folder", async () => {
    const cli = await importAtKitRoot(target, async () => ({
      ...(await import("../plan-loop/queue-lease.js")),
      ...(await import("../plan-loop/path-claims.js")),
      ...(await import("../plan-loop/plan-state.js")),
      ...(await import("../plan-loop/codex.js")),
      ...(await import("../plan-index/plan-index.js")),
      ...(await import("../invariants/hooks-health.js")),
    }));
    const root = await makeTempDir("ak-kit-root-state-");
    const write = async (rel: string, text: string) => {
      await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
      await writeFile(path.join(root, rel), text);
    };
    await write(`${target}/HANDOFF.md`, "# HANDOFF\n\n- **Plan:** `a.plan.md`\n");
    await write(
      `${target}/plans/a.plan.md`,
      "---\nname: A\ntodos:\n  - id: t1\n    content: x\n    status: pending\n---\n",
    );
    await write(`${target}/commands/run-plan.md`, "# Run plan\n");
    // What the other folder holds must not count: neither its plan nor its lease.
    await write(`${other}/HANDOFF.md`, "# HANDOFF\n\n- **Plan:** `b.plan.md`\n");
    await write(kitPathAt(other, "context/run-plan-all.lock"), "not a lease");
    const before = await listTree(root);

    const held = cli.acquireQueueLease(root);
    if (!held.ok) throw new Error(held.message);
    try {
      expect(held.handle.takeover).toBeNull();
      expect(cli.acquireQueueLease(root)).toMatchObject({ ok: false, verdict: { kind: "held" } });
      expect(cli.acquirePlanWriterLease(root, "agent-kit run-plan").kind).toBe("refused");

      const owner = (pid: number) => ({ pid, start: null, sessionId: `s-${pid}` });
      const probe = { alive: () => true };
      const doc = `${target}/HANDOFF.md`;
      expect(await cli.claimPaths(root, [doc], owner(1001), { probe })).toMatchObject({ ok: true });
      expect(await cli.claimPaths(root, [target], owner(2002), { probe })).toMatchObject({
        ok: false,
      });

      expect(await cli.resolveActivePlanPath(root)).toBe(
        path.join(root, target, "plans/a.plan.md"),
      );
      await cli.writePlanIndex(root);
      const index = JSON.parse(
        await readFile(path.join(root, kitPathAt(target, "context/plan-index.json")), "utf8"),
      );
      expect(index.plans).toMatchObject([{ file: "a.plan.md", role: "active" }]);

      const prompt = await cli.codexPrompt(root, "/run-plan");
      expect(prompt).toMatchObject({
        ok: true,
        prompt: expect.stringContaining(`Read \`${target}/commands/run-plan.md\` now`),
      });

      const added = (await listTree(root)).filter((rel) => !before.includes(rel));
      expect(added).toContain(kitPathAt(target, "context/run-plan-all.lock"));
      const state = path.posix.dirname(kitPathAt(target, "context/run-plan-all.lock"));
      expect(added.filter((rel) => !rel.startsWith(`${state}/`))).toEqual([]);
    } finally {
      held.handle.release();
    }

    // Only a script under this root's hooks/agent/ is an adapter; the dot is literal.
    const command = (rel: string) => [{ command: `sh "$ROOT"/${rel} --json` }];
    await write(
      `${target}/hooks.json`,
      JSON.stringify({
        hooks: {
          sessionStart: command(`${target}/hooks/agent/session-start.sh`),
          preCompact: command(`${other}/hooks/agent/other-root.sh`),
          beforeShellExecution: command(`x${target.slice(1)}/hooks/agent/no-dot.sh`),
        },
      }),
    );
    const health = await cli.assessHooksHealth(root);
    expect(health.hooksJsonPath).toBe(`${target}/hooks.json`);
    expect(health.reasons.filter((r) => r.startsWith("missing adapter script"))).toEqual([
      `missing adapter script: \`${target}/hooks/agent/session-start.sh\``,
    ]);
  });

  it("ignores, creates and scopes the kit's own paths", async () => {
    const cli = await importAtKitRoot(target, async () => ({
      ...(await import("../commands/update-all.js")),
      ...(await import("../scanner/detect-repository.js")),
      ...(await import("../scanner/safe-fixes.js")),
      ...(await import("../scanner/scan.js")),
    }));
    expect(cli.KIT_PATHSPECS).toEqual([
      target,
      ".claude",
      ".qwen/commands",
      ".qwen/settings.json",
      ".agents/skills",
      ".codex/hooks.json",
      "autogit",
      "git-hooks",
      "AGENTS.md",
      "CLAUDE.md",
      ".gitignore",
    ]);
    const ignored = [
      "HANDOFF.md",
      "dogfood/",
      "context/readiness.json",
      "context/install-health.json",
      "context/flight-log.json",
      "context/mission-timing.json",
      "context/outcome-ledger.json",
      "context/test-results.json",
      "context/gate-exit.json",
      "context/review-ledger.json",
      "context/cost-ledger.ndjson",
      "context/worker-todos.ndjson",
      "context/session-hours.json",
      "context/plan-index.json",
      "context/run-plan-all.lock",
      "context/claims/",
      "context/worktrees/",
      "loop-logs/",
    ];
    expect(cli.KIT_OWNED_IGNORE_PATTERNS).toEqual(ignored.map((rel) => kitPathAt(target, rel)));

    const root = await makeTempDir("ak-kit-root-scan-");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
    const fixes = await cli.executeSafeReadinessFixes(root, { generatorVersion: "0.0.0" });
    const made = fixes.changes.filter((c) => c.id === "ensure-agent-kit-directory");
    expect(made.map((c) => c.path)).toEqual([
      target,
      ...["context", "context/current", "context/backups", "plans", "memory"].map((rel) =>
        kitPathAt(target, rel),
      ),
    ]);
    // What git does with the written lines, not only their text.
    const check = (rel: string) =>
      spawnSync("git", ["check-ignore", "-q", rel], { cwd: root }).status === 0;
    for (const rel of ignored) {
      const file = kitPathAt(target, rel.endsWith("/") ? `${rel}x` : rel);
      expect(check(file), file).toBe(true);
      expect(check(`x${file}`), file).toBe(false);
    }
    expect(check(`${target}/plans/a.plan.md`)).toBe(false);

    // Neither the kit folder nor the user's own .cursor makes a repository non-empty.
    await mkdir(path.join(root, ".cursor"), { recursive: true });
    const scan = await cli.runScanner(root);
    expect(scan.isGreenfield).toBe(true);
    expect(scan.agentKit).toMatchObject({ hasPlans: true, hasMemory: true, hasHandoff: false });
  });

  it("tells the user's Cursor files from the kit's", async () => {
    const cli = await importAtKitRoot(target, async () => ({
      ...(await import("../lifecycle/l0.js")),
      ...(await import("../scanner/detect-ide.js")),
    }));
    const root = await makeTempDir("ak-kit-root-ide-");
    const write = async (rel: string) => {
      await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
      await writeFile(path.join(root, rel), "x\n");
    };
    await write(kitPathAt(target, "agent-kit.json"));
    for (const { target: rel } of cli.L0_ARTIFACTS) await write(rel);
    expect(await cli.detectIde(root)).toMatchObject({ ide: "unknown" });
    await write(".cursor/rules/mine.mdc");
    expect(await cli.detectIde(root)).toMatchObject({ ide: "cursor" });
  });

  it("names the target in what agents and people read", async () => {
    const cli = await importAtKitRoot(target, async () => ({
      ...(await import("../commands/launch.js")),
      ...(await import("../commands/validate.js")),
      ...(await import("../commands/handoff.js")),
      ...(await import("../hooks/hard-rules.js")),
      ...(await import("../hooks/pre-compact.js")),
      ...(await import("../hooks/handoff-excerpt.js")),
      ...(await import("../hooks/session-start.js")),
    }));
    const root = await makeTempDir("ak-kit-root-text-");
    const write = async (rel: string, text: string) => {
      await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
      await writeFile(path.join(root, rel), text);
    };
    await write(`${target}/HANDOFF.md`, `# HANDOFF\n\n${"notes\n".repeat(200)}`);
    await write(`${target}/commands/start-project.md`, "# x\n");
    await write(kitPathAt(target, "dogfood/README.md"), "### Unprocessed Files\n\n- `note.md`\n");
    const { additional_context: session } = await cli.buildSessionStartAdditionalContext(
      root,
      {},
      { cliScript: null, liveRoster: () => Promise.reject(new Error("off")) },
    );
    const texts = [
      cli.HARD_RULES,
      cli.PI_HOST_HITL,
      cli.QWEN_HOST_HITL,
      cli.CODEX_HOST_HITL,
      cli.DOGFOOD_INBOX_HINT,
      cli.buildPreCompactUserMessage({}).user_message,
      cli.buildPreCompactUserMessage({ context_usage_percent: 99 }).user_message,
      cli.interactiveSlashPointer("qa", "Codex"),
      JSON.stringify(cli.handoffCommand),
    ];
    for (const text of texts) {
      expect(text).toContain(`${target}/`);
      expect(text).not.toContain(`${other}/`);
    }
    expect(session).toContain(cli.DOGFOOD_INBOX_HINT);
    expect(session).toContain(`\`${target}/HANDOFF.md\``);
    expect(session).not.toContain(`${other}/`);
    expect(cli.slashSourcePath("/run-plan")).toBe(path.join(target, "commands", "run-plan.md"));

    expect(cli.isHandoffPath(`/repo/${target}/HANDOFF.md`)).toBe(true);
    expect(cli.isHandoffPath(`/repo/${other}/HANDOFF.md`)).toBe(false);
    expect(cli.isPlanPath(`/repo/${target}/plans/a.plan.md`)).toBe(true);
    expect(cli.isPlanPath(`/repo/x${target}/plans/a.plan.md`)).toBe(false);
  });
});
