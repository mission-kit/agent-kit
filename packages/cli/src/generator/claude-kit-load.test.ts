import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { detectContext } from "../scanner/detect-repository.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { fileExists } from "../utils/fs.js";
import { CLAUDE_HITL_FALLBACK } from "./claude-command-adapters.js";
import {
  AGENT_KIT_COMMAND_REL,
  CLAUDE_MD_REL,
  generateClaudeKitLoadArtifacts,
  migrateClaudeMdCommitSection,
  planCommitSectionRemoval,
  renderAgentKitCommand,
  renderClaudeMd,
  SHIPPED_COMMIT_SECTION,
} from "./claude-kit-load.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const factoryClaudePath = path.join(REPO_ROOT, CLAUDE_MD_REL);
const factoryCommandPath = path.join(REPO_ROOT, AGENT_KIT_COMMAND_REL);
/** Factory dogfood files are private-only; public-sync does not allowlist them. */
const factoryKitLoadPresent = existsSync(factoryClaudePath) && existsSync(factoryCommandPath);

/** The consumer `CLAUDE.md` as the kit wrote it before the section was dropped. */
const PREVIOUS_CLAUDE_MD = renderClaudeMd().replace(
  "## Non-goals",
  `${SHIPPED_COMMIT_SECTION}\n\n## Non-goals`,
);

describe("generateClaudeKitLoadArtifacts", () => {
  it("keeps consumer Non-goals to one line without factory references", () => {
    const claudeMd = renderClaudeMd();
    expect(claudeMd).toContain(
      "## Non-goals\n\nDo not clone other Cursor hooks (Claude gets only the SessionStart context and PreToolUse(Bash) guard hooks; `agent-kit launch` and `agent-kit statusline` are CLI commands, not hooks); never `/git-prod` from a headless tick.\n",
    );
    for (const rendered of [claudeMd, renderAgentKitCommand()]) {
      expect(rendered).not.toContain("A7");
      expect(rendered).not.toContain("ADR");
    }
  });

  it("carries no commit message rule for the consumer repository", () => {
    expect(renderClaudeMd()).not.toMatch(/Commit messages|Co-Authored-By|Claude-Session/);
  });

  it("shares the adapter HITL fallback sentence", () => {
    expect(renderClaudeMd()).toContain(
      `${CLAUDE_HITL_FALLBACK} Skip or cancel means stop. Never \`/git-prod\` without an explicit operator yes.`,
    );
  });

  it("matches the pack-contract canonical fences", async () => {
    const docs = await readFile(path.join(REPO_ROOT, "docs/claude-cli-kit-load.md"), "utf8");
    expect(docs).toContain(renderClaudeMd().trimEnd());
    expect(docs).toContain(renderAgentKitCommand().trimEnd());
  });

  it.skipIf(!factoryKitLoadPresent)(
    "keeps factory dogfood files identical to generator snippets, plus the factory trailer rule",
    async () => {
      expect(await readFile(factoryClaudePath, "utf8")).toBe(PREVIOUS_CLAUDE_MD);
      expect(await readFile(factoryCommandPath, "utf8")).toBe(renderAgentKitCommand());
    },
  );

  it("writes CLAUDE.md and /agent-kit on first run", async () => {
    const root = await makeTempDir("ak-claude-load-");
    const results = await generateClaudeKitLoadArtifacts(root);

    expect(results).toEqual([
      { relativePath: CLAUDE_MD_REL, status: "applied" },
      { relativePath: AGENT_KIT_COMMAND_REL, status: "applied" },
    ]);

    expect(await readFile(path.join(root, CLAUDE_MD_REL), "utf8")).toBe(renderClaudeMd());
    expect(await readFile(path.join(root, AGENT_KIT_COMMAND_REL), "utf8")).toBe(
      renderAgentKitCommand(),
    );

    const context = await detectContext(root);
    expect(context.hasAgentGuidance).toBe(true);
    expect(context.sources).toEqual(
      expect.arrayContaining([{ source: "file", value: "CLAUDE.md:agent guidance" }]),
    );
  });

  it("skips existing consumer files without overwriting them", async () => {
    const root = await makeTempDir("ak-claude-load-skip-");
    await writeFile(path.join(root, CLAUDE_MD_REL), "# Existing Claude notes\n", "utf8");

    const results = await generateClaudeKitLoadArtifacts(root);

    expect(results).toContainEqual({
      relativePath: CLAUDE_MD_REL,
      status: "skipped-customized",
    });
    expect(results).toContainEqual({
      relativePath: AGENT_KIT_COMMAND_REL,
      status: "applied",
    });
    expect(await readFile(path.join(root, CLAUDE_MD_REL), "utf8")).toBe(
      "# Existing Claude notes\n",
    );
    expect(await fileExists(path.join(root, AGENT_KIT_COMMAND_REL))).toBe(true);
  });
});

describe("planCommitSectionRemoval", () => {
  it("turns the previous template into the current one, byte for byte", () => {
    expect(planCommitSectionRemoval(PREVIOUS_CLAUDE_MD)).toEqual({
      status: "shipped",
      content: renderClaudeMd(),
    });
  });

  it("keeps everything the consumer wrote around the section", () => {
    const content = `# Mine\n\nIntro.\n\n${SHIPPED_COMMIT_SECTION}\n\n# Tail\n\nKeep me.\n`;
    expect(planCommitSectionRemoval(content)).toEqual({
      status: "shipped",
      content: "# Mine\n\nIntro.\n\n# Tail\n\nKeep me.\n",
    });
  });

  it.each(["", "\n", "\n\n"])("removes the section at the end of the file (%j)", (tail) => {
    expect(planCommitSectionRemoval(`# Mine\n\n${SHIPPED_COMMIT_SECTION}${tail}`)).toEqual({
      status: "shipped",
      content: "# Mine\n",
    });
  });

  it.each([
    ["one word changed", SHIPPED_COMMIT_SECTION.replace("Never append", "Do not append")],
    ["a line added", `${SHIPPED_COMMIT_SECTION}\n\nSign off every commit.`],
    ["a subsection added", `${SHIPPED_COMMIT_SECTION}\n\n### Scope\n\nAll branches.`],
    ["CRLF line endings", SHIPPED_COMMIT_SECTION.replaceAll("\n", "\r\n")],
  ])("reports a changed section: %s", (_name, section) => {
    expect(planCommitSectionRemoval(`# Mine\n\n${section}\n\n## Next\n`)).toEqual({
      status: "differs",
      section,
    });
  });

  it("ignores a file without the section and a section of the consumer's own", () => {
    for (const content of ["", "# Mine\n", "## Commit messages\n\nUse the imperative mood.\n"]) {
      expect(planCommitSectionRemoval(content)).toEqual({ status: "absent" });
    }
  });
});

describe("migrateClaudeMdCommitSection", () => {
  const read = (root: string) => readFile(path.join(root, CLAUDE_MD_REL), "utf8");

  it("removes the shipped section once and then has nothing to remove", async () => {
    const root = await makeTempDir("ak-claude-migrate-");
    await writeFile(path.join(root, CLAUDE_MD_REL), PREVIOUS_CLAUDE_MD, "utf8");
    const first = await migrateClaudeMdCommitSection(root);
    expect(first.written).toEqual([CLAUDE_MD_REL]);
    expect(first.message).toContain("removed");
    expect(await read(root)).toBe(renderClaudeMd());
    const second = await migrateClaudeMdCommitSection(root);
    expect(second.written).toEqual([]);
    expect(second.message).toContain("there is no such section");
  });

  it("leaves a changed section in place and says why", async () => {
    const root = await makeTempDir("ak-claude-migrate-");
    const edited = PREVIOUS_CLAUDE_MD.replace("Never append", "Do not append");
    await writeFile(path.join(root, CLAUDE_MD_REL), edited, "utf8");
    const result = await migrateClaudeMdCommitSection(root);
    expect(result.written).toEqual([]);
    expect(result.message).toContain("differs from the text");
    expect(await read(root)).toBe(edited);
  });

  it("does nothing without a CLAUDE.md", async () => {
    const root = await makeTempDir("ak-claude-migrate-");
    expect((await migrateClaudeMdCommitSection(root)).written).toEqual([]);
    expect(await fileExists(path.join(root, CLAUDE_MD_REL))).toBe(false);
  });

  it("keeps the rule in the kit's own repository", async () => {
    const root = await makeTempDir("ak-claude-migrate-");
    await mkdir(path.join(root, "packages", "cli"), { recursive: true });
    await writeFile(
      path.join(root, "packages", "cli", "package.json"),
      JSON.stringify({ name: "@dadado/agent-kit-cli" }),
      "utf8",
    );
    await writeFile(path.join(root, CLAUDE_MD_REL), PREVIOUS_CLAUDE_MD, "utf8");
    const result = await migrateClaudeMdCommitSection(root);
    expect(result.written).toEqual([]);
    expect(result.message).toContain("kit's own repository");
    expect(await read(root)).toBe(PREVIOUS_CLAUDE_MD);
  });

  it.skipIf(process.platform === "win32")("never writes through a symlink", async () => {
    const root = await makeTempDir("ak-claude-migrate-");
    const outside = path.join(await makeTempDir("ak-claude-outside-"), "shared.md");
    await writeFile(outside, PREVIOUS_CLAUDE_MD, "utf8");
    await symlink(outside, path.join(root, CLAUDE_MD_REL));
    const left = await migrateClaudeMdCommitSection(root);
    expect(left.written).toEqual([]);
    expect(left.message).toContain("behind a symlink");
    expect(await readFile(outside, "utf8")).toBe(PREVIOUS_CLAUDE_MD);
  });
});
