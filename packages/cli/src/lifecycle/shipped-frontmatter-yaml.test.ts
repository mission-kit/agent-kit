/**
 * Guard: every Markdown and `.mdc` file that reaches the public repository has frontmatter
 * that a YAML parser accepts. Readers with a real parser refuse the file or the whole kit
 * (pi drops the prompt template, the Cursor plugin store refused the 6.38.1 listing), while
 * Cursor and Claude Code tolerate it, so a plain `description: a: b` value ships unnoticed.
 *
 * - Public repository: every tracked file, `registry/**` included. It is edited there.
 * - Factory: the tree that `scripts/sync-public.mjs --out` writes, with its generated files,
 *   plus what that tree leaves out: the registry copy and the factory-only kit files.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { parseDocument } from "yaml";
import { makeTempDir } from "../test-support/temp-dir.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
/** Only the factory has the sync script. */
const SYNC_SCRIPT = path.join(REPO_ROOT, "scripts/sync-public.mjs");
const FACTORY_ONLY = ["registry", ".cursor", ".claude/commands"];
/** Working state of the factory, never published. */
const FACTORY_STATE = /^\.cursor\/(?:plans|memory|context)\//;

const OPEN_RE = /^\uFEFF?---[ \t]*\r?\n/;
const FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

/** Parser problems with a file's frontmatter; `[]` when there is none or it parses. */
function frontmatterYamlProblems(raw: string): string[] {
  if (!OPEN_RE.test(raw)) return [];
  const match = FRONTMATTER_RE.exec(raw);
  if (!match) return ["the frontmatter block is not closed"];
  const doc = parseDocument(match[1] ?? "", { prettyErrors: false });
  const messages = [...doc.errors, ...doc.warnings].map((e) => e.message.split("\n")[0] ?? "");
  if (messages.length > 0) return messages;
  let value: unknown;
  try {
    value = doc.toJS();
  } catch (error) {
    return [String(error)];
  }
  if (value !== null && (typeof value !== "object" || Array.isArray(value))) {
    return ["frontmatter is not a key/value mapping"];
  }
  return [];
}

const isMarkdown = (file: string) => /\.(?:md|mdc)$/i.test(file);

async function markdownUnder(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && isMarkdown(e.name))
    .map((e) => path.join(e.parentPath, e.name));
}

function trackedMarkdown(root: string, pathspec: string[] = []): string[] {
  return execFileSync("git", ["ls-files", "-z", "--", ...pathspec], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((file) => isMarkdown(file) && existsSync(path.join(root, file)))
    .map((file) => path.join(root, file));
}

/** `<path>: <problem>` for each file that a YAML parser rejects. */
async function rejectedFiles(root: string, files: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const file of files) {
    const problems = frontmatterYamlProblems(await readFile(file, "utf8"));
    if (problems.length > 0) out.push(`${path.relative(root, file)}: ${problems.join("; ")}`);
  }
  return out.sort();
}

const HINT = 'quote the value (description: "...")';

describe("frontmatterYamlProblems", () => {
  it.each([
    ["an unquoted value with `: `", "---\ndescription: Cancel a plan: drop it.\n---\n"],
    ["a glob read as an alias", "---\nglobs: *.ts\n---\n"],
    ["a repeated key", "---\nname: a\nname: b\n---\n"],
    ["a list", "---\n- a\n---\n"],
    ["a block that never closes", "---\nname: a\n"],
    ["CRLF line ends", "---\r\ndescription: a: b\r\n---\r\n"],
  ])("rejects %s", (_label, raw) => {
    expect(frontmatterYamlProblems(raw)).not.toEqual([]);
  });

  it.each([
    ["the quoted form", '---\ndescription: "Cancel a plan: drop it."\n---\n'],
    ["plain values", "---\nname: x\ndescription: Does the thing.\n---\n"],
    ["an empty block", "---\n---\n"],
    ["a file without frontmatter", "# Title\n\n---\n\na: b: c\n"],
  ])("accepts %s", (_label, raw) => {
    expect(frontmatterYamlProblems(raw)).toEqual([]);
  });
});

describe("files that reach the public repository", () => {
  let work: string;

  beforeEach(async () => {
    work = await makeTempDir("frontmatter-yaml-");
  });

  it("names a broken rule and a broken registry skill in a tree", async () => {
    for (const [file, description] of [
      [".cursor/rules/bad.mdc", "Rule: broken"],
      [".cursor/rules/good.mdc", '"Rule: fine"'],
      ["registry/skills/core/bad/SKILL.md", "Skill: broken"],
    ] as const) {
      await mkdir(path.dirname(path.join(work, file)), { recursive: true });
      await writeFile(path.join(work, file), `---\ndescription: ${description}\n---\n`);
    }
    const rejected = await rejectedFiles(work, await markdownUnder(work));
    expect(rejected.map((line) => line.split(":")[0])).toEqual([
      ".cursor/rules/bad.mdc",
      "registry/skills/core/bad/SKILL.md",
    ]);
  });

  it.runIf(existsSync(SYNC_SCRIPT))("parse in the generated public tree (factory)", async () => {
    const tree = path.join(work, "tree");
    execFileSync(process.execPath, [SYNC_SCRIPT, "--out", tree], { cwd: REPO_ROOT, stdio: "pipe" });
    const files = await markdownUnder(tree);
    expect(files.length).toBeGreaterThan(100);
    expect(await rejectedFiles(tree, files), HINT).toEqual([]);
  });

  it("parse in this repository", async () => {
    const files = existsSync(SYNC_SCRIPT)
      ? trackedMarkdown(REPO_ROOT, FACTORY_ONLY).filter(
          (file) => !FACTORY_STATE.test(path.relative(REPO_ROOT, file)),
        )
      : trackedMarkdown(REPO_ROOT);
    expect(files.some((file) => file.includes(`${path.sep}registry${path.sep}`))).toBe(true);
    expect(files.length).toBeGreaterThan(50);
    expect(await rejectedFiles(REPO_ROOT, files), HINT).toEqual([]);
  });
});
