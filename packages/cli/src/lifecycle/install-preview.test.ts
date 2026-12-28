import { describe, expect, it } from "vitest";
import { claudeHarness } from "../harness/claude.js";
import {
  buildInstallPreview,
  cursorArea,
  formatInstallPreview,
  summarizeWrites,
} from "./install-preview.js";

const TARGETS = [
  ".cursor/commands/start-project.md",
  ".cursor/commands/run-plan.md",
  ".cursor/rules/ux-tone.mdc",
  ".cursor/hooks.json",
  ".cursor/hooks/agent/session-start.sh",
  "autogit/gitupdate.md",
  "autogit/plan-routine.md",
  "git-hooks/prepare-commit-msg",
];

describe("install preview", () => {
  it("groups .cursor targets by area and counts hooks.json as hooks", () => {
    expect(cursorArea(".cursor/hooks.json")).toBe("hooks");
    expect(cursorArea(".cursor/commands/a.md")).toBe("commands");
  });

  it("lists root files with create or update and skips create-if-missing files that exist", async () => {
    const present = new Set(["/r/.gitignore", "/r/AGENTS.md", "/r/autogit/"]);
    const preview = await buildInstallPreview({
      projectRoot: "/r",
      targets: [...TARGETS, ".cursor/commands/run-plan.md"],
      existsImpl: async (p) => present.has(p) || present.has(`${p}/`),
    });
    expect(preview.cursorTotal).toBe(5);
    expect(preview.cursorAreas).toEqual([
      { area: "commands", count: 2 },
      { area: "hooks", count: 2 },
      { area: "rules", count: 1 },
    ]);
    expect(preview.root).toEqual([
      { path: "CLAUDE.md", state: "create" },
      { path: ".gitignore", state: "update" },
      { path: "autogit/", state: "update", files: 2 },
      { path: "git-hooks/", state: "create", files: 1 },
    ]);
    expect(preview.harnesses).toEqual([
      { where: ".claude/", writes: [".claude/commands/agent-kit.md (create)"] },
    ]);
  });

  it("names the packs and skills chosen from the repository", async () => {
    const additions = [{ kind: "pack", id: "devops", because: ".github/workflows/ci.yml" }];
    const preview = await buildInstallPreview({
      projectRoot: "/r",
      targets: TARGETS,
      additions,
      existsImpl: async () => false,
    });
    expect(formatInstallPreview(preview)).toContain(
      "  added     pack devops (found .github/workflows/ci.yml)",
    );
  });

  it("says that git init runs first", async () => {
    const preview = await buildInstallPreview({
      projectRoot: "/r",
      targets: TARGETS,
      existsImpl: async () => false,
    });
    expect(formatInstallPreview(preview).join("\n")).not.toContain("git init");
    expect(formatInstallPreview({ ...preview, gitInit: true })[1]).toContain("git init");
  });

  it("names the .claude writes when --claude applies", async () => {
    const preview = await buildInstallPreview({
      projectRoot: "/r",
      targets: TARGETS,
      harnesses: [await claudeHarness.plan("/r")],
      existsImpl: async () => false,
    });
    expect(formatInstallPreview(preview).filter((l) => l.startsWith("  .claude/"))).toEqual([
      "  .claude/  .claude/commands/agent-kit.md (create); .claude/commands/<command>.md (one adapter per kit command); .claude/settings.json (SessionStart and PreToolUse(Bash) hooks, permission rows)",
    ]);
  });

  it("names the statusLine only with --claude-statusline", async () => {
    const base = { projectRoot: "/r", targets: TARGETS, existsImpl: async () => false };
    const without = await buildInstallPreview({
      ...base,
      harnesses: [await claudeHarness.plan("/r")],
    });
    expect(formatInstallPreview(without).join("\n")).not.toContain("statusLine");
    const withFlag = await buildInstallPreview({ ...base, claudeStatusline: true });
    expect(formatInstallPreview(withFlag).join("\n")).toContain(".claude/settings.json statusLine");
  });

  it("lists the VS Code files when VS Code is detected", async () => {
    const preview = await buildInstallPreview({
      projectRoot: "/r",
      targets: TARGETS,
      ide: "vscode",
      existsImpl: async (p) => p === "/r/.vscode/settings.json",
    });
    const paths = preview.root.map((e) => e.path);
    expect(paths).toContain(".github/copilot-instructions.md");
    expect(paths).toContain(".vscode/security-review.agent.md");
    expect(paths).not.toContain(".vscode/settings.json");
  });

  it("formats a short preview: one line per surface, never one per file", async () => {
    const preview = await buildInstallPreview({
      projectRoot: "/r",
      targets: TARGETS,
      existsImpl: async () => false,
    });
    const lines = formatInstallPreview(preview);
    expect(lines.length).toBeLessThanOrEqual(5);
    expect(lines.join("\n")).toContain("5 kit files (2 commands, 2 hooks, 1 rules)");
    expect(lines.join("\n")).toContain("AGENTS.md (create)");
    expect(lines.join("\n")).not.toContain("start-project.md");
  });

  it("summarizes written files by area in one line", () => {
    expect(
      summarizeWrites({ written: TARGETS, unchanged: [".cursor/rules/memory-loop.mdc"] }),
    ).toBe("Wrote 8 file(s) (2 autogit, 2 commands, 2 hooks, 1 git-hooks, 1 rules); 1 unchanged");
  });
});
