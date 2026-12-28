/**
 * The dashboard's server modules with the kit folder at `.cursor` and at `.missionkit`
 * (ADR 2026-12-22_neutral-layout-missionkit-folder, 4g): what the page may write, what it
 * refuses, what triggers a refresh, and which paths it reads and names. A path missed in
 * one of these fails without a message. `dashboard-data.mjs` runs as a child process, so
 * only its modules can be tested at the second root.
 */
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { kitPathAt } from "../migrate/mapping.js";
import { importAtKitRoot, TESTED_KIT_ROOTS } from "../test-support/kit-root.js";
import { makeTempDirSync } from "../test-support/temp-dir.js";

describe.each(TESTED_KIT_ROOTS)("kit folder %s", (root) => {
  const other = TESTED_KIT_ROOTS.find((r) => r !== root) as string;
  const load = () =>
    importAtKitRoot(root, async () => ({
      ...(await import("../../../../dashboard/lib/guards.mjs")),
      ...(await import("../../../../dashboard/lib/live-refresh.mjs")),
      ...(await import("../../../../dashboard/lib/run-logs.mjs")),
      ...(await import("../../../../dashboard/lib/semantic-model.mjs")),
      ...(await import("../../../../dashboard/lib/ship-lane.mjs")),
      ...(await import("../../../../dashboard/lib/workspace-docs.mjs")),
      ...(await import("../../../../dashboard/lib/kit-paths.mjs")),
    }));
  const write = (repo: string, rel: string, text = "x\n") => {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), text);
  };

  it("writes only this folder's config.json and refuses one that points elsewhere", async () => {
    const { resolveContextConfigPath } = await load();
    const fs = { existsSync, realpathSync, mkdirSync };
    const repo = realpathSync(makeTempDirSync("ak-dash-root-"));
    const file = join(repo, kitPathAt(root, "context/config.json"));
    expect(resolveContextConfigPath(repo, fs)).toEqual({ ok: true, path: file });
    expect(existsSync(dirname(file))).toBe(true);
    expect(existsSync(join(repo, other))).toBe(false);

    const refused = { ok: false, error: "path escape" };
    const outside = makeTempDirSync("ak-dash-outside-");
    write(outside, kitPathAt(root, "context/config.json"));
    symlinkSync(join(outside, kitPathAt(root, "context/config.json")), file);
    expect(resolveContextConfigPath(repo, fs)).toEqual(refused);

    const inside = realpathSync(makeTempDirSync("ak-dash-root-"));
    write(inside, kitPathAt(other, "context/config.json"));
    const link = join(inside, kitPathAt(root, "context/config.json"));
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(inside, kitPathAt(other, "context/config.json")), link);
    expect(resolveContextConfigPath(inside, fs)).toEqual(refused);
  });

  it("refreshes on a change to any kit path, and not on the other folder", async () => {
    const cli = await load();
    const watched = cli.resolveWatchPaths("/repo", "/kit/dashboard");
    const paths = Object.values(cli.KIT_PATHS).flatMap((group) =>
      Object.values<string>({ ...group }),
    );
    for (const rel of [...paths, ...cli.SNAPSHOT_REPO_SOURCE_RELS]) {
      expect(cli.isCoveredByWatchPaths(watched, join("/repo", rel)), rel).toBe(true);
    }
    expect(cli.isCoveredByWatchPaths(watched, join("/repo", other, "HANDOFF.md"))).toBe(false);
    // The Cursor application's own folder does not move with the kit.
    expect(cli.resolveAgentTranscriptsWatchPath("/repo", "/home/u")).toBe(
      "/home/u/.cursor/projects/repo/agent-transcripts",
    );
  });

  it("knows memory, plans and HANDOFF as docs-only changes", async () => {
    const { classifyReleasePending } = await load();
    const docs = (path: string) =>
      classifyReleasePending({ commits: [{ headline: "chore: x", parents: ["p"], paths: [path] }] })
        .docs === 1;
    for (const rel of ["HANDOFF.md", "memory/_index.md", "plans/a.plan.md", "dogfood/n.md"]) {
      const path = kitPathAt(root, rel);
      expect(docs(path), rel).toBe(true);
      expect(docs(kitPathAt(other, rel)), rel).toBe(false);
      expect(docs(`x${path.slice(1)}`), rel).toBe(false);
    }
    for (const rel of ["HANDOFF.md.bak", "commands/a.md", "plansx/a.md", "rules/r.mdc"]) {
      expect(docs(`${root}/${rel}`), rel).toBe(false);
    }
    expect(["docs/a.txt", "dogfood/a", "README.md"].map(docs)).toEqual([true, true, true]);
    expect(["src/docs/a.md", "src/README.md"].map(docs)).toEqual([false, false]);
  });

  it("reads rules, decisions and run logs from this folder and names it", async () => {
    const cli = await load();
    const repo = makeTempDirSync("ak-dash-root-");
    const logStamp = (folder: string) => `2026120${folder === root ? 1 : 2}-120000000`;
    for (const folder of [root, other]) {
      const id = folder.slice(1);
      write(repo, `${folder}/rules/${id}.mdc`);
      write(repo, `${folder}/memory/decisions/${id}.md`);
      write(repo, kitPathAt(folder, `loop-logs/tick-${logStamp(folder)}.log`));
    }
    write(repo, ".agent-kit/loop-logs/tick-20261203-120000000.log");
    const id = root.slice(1);
    expect(cli.collectRules(repo).map((r) => r.path)).toEqual([`${root}/rules/${id}.mdc`]);
    expect(cli.collectDecisionIndex(repo).map((d) => d.path)).toEqual([
      `${root}/memory/decisions/${id}.md`,
    ]);
    const logs = (env: Record<string, string>) =>
      cli.collectRunLogs(repo, { stateDir: cli.resolveRunnerStateDir(env) }).map((row) => row.path);
    expect(logs({})).toEqual([kitPathAt(root, `loop-logs/tick-${logStamp(root)}.log`)]);
    for (const name of ["AGENT_KIT_STATE_ROOT", "MISSIONKIT_STATE_ROOT"]) {
      expect(logs({ [name]: ".agent-kit" })).toEqual([
        ".agent-kit/loop-logs/tick-20261203-120000000.log",
      ]);
      expect(logs({ [name]: "../elsewhere" })).toEqual([
        kitPathAt(root, `loop-logs/tick-${logStamp(root)}.log`),
      ]);
    }
  });

  it("resolves the active plan and the review commands inside this folder", async () => {
    const cli = await load();
    const planPath = (ref: string) =>
      cli.parseHandoffMarkdown(`# HANDOFF\n\n- **Plan:** \`${ref}\`\n`)?.planPath;
    for (const ref of ["a.plan.md", "plans/a.plan.md", `${root}/plans/a.plan.md`]) {
      expect(planPath(ref), ref).toBe(`${root}/plans/a.plan.md`);
    }
    expect(cli.buildPerPlanExternalReviewPasteCommand("a.plan.md")).toBe(
      `${root}/scripts/plan-external-review.sh --force --interactive a.plan.md`,
    );
  });
});
