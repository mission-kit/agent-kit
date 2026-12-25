import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { makeTempDirSync } from "../test-support/temp-dir.js";

const repoRoot = resolve(fileURLToPath(import.meta.url), "../../../../..");

/**
 * The git routines are executed by agents in a shell where nobody can close an
 * editor: a git command that opens one hangs the run. This contract reads the
 * git commands a routine names (inline code and fenced blocks) and fails on a
 * form that opens an editor or an interactive prompt.
 *
 * Not reported: a bare command name used as a noun (`git merge`), and a command
 * the sentence forbids ("never `git rebase -i`").
 */

const SURFACES = [
  ".cursor/commands/git-staging.md",
  ".cursor/commands/git-prod.md",
  ".cursor/commands/kit-prod.md",
  ".cursor/commands/resolve-conflicts.md",
  ".cursor/commands/hotfix.md",
  ".cursor/skills/core/hitl-gates/promote-merge-wait.md",
  "autogit/gitupdate.md",
] as const;

/** Omitted from the public tree, so absent when the public mirror runs this test. */
const FACTORY_ONLY = new Set<string>([".cursor/commands/kit-prod.md"]);

/** Splits shell text into simple commands of words, without the quotes. */
function shellCommands(text: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else word = (word ?? "") + ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      word = word ?? "";
    } else if (ch === "#" && word === null) {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else if (ch === "\\" && text[i + 1] === "\n") {
      i++;
    } else if (/[\n;|&()]/.test(ch)) {
      endCommand();
    } else if (/\s/.test(ch)) {
      endWord();
    } else {
      word = (word ?? "") + ch;
    }
  }
  endCommand();
  return commands;
}

/** Long option by name (`--message`, `--message=x`) or a short flag, alone or in a cluster (`-am`). */
function has(args: string[], ...names: string[]): boolean {
  return names.some((name) =>
    args.some((arg) =>
      name.startsWith("--")
        ? arg === name || arg.startsWith(`${name}=`)
        : /^-[A-Za-z]/.test(arg) && arg.slice(1).includes(name.slice(1)),
    ),
  );
}

const NO_OP_EDITOR = /^(true|:)$/;

function opensEditor(words: string[], ordered: boolean): boolean {
  const env = new Map<string, string>();
  let at = 0;
  for (; at < words.length; at++) {
    const assignment = /^([A-Za-z_]\w*)=(.*)$/s.exec(words[at] as string);
    if (assignment) env.set(assignment[1] as string, assignment[2] as string);
    else if (words[at] !== "env" && words[at] !== "$") break;
  }
  if (words[at] !== "git") return false;
  at++;
  for (; at < words.length && (words[at] as string).startsWith("-"); at++) {
    if (words[at] === "-c") {
      const config = /^(core|sequence)\.editor=(.*)$/i.exec(words[at + 1] ?? "");
      if (config) {
        const name = config[1]?.toLowerCase() === "core" ? "GIT_EDITOR" : "GIT_SEQUENCE_EDITOR";
        if (!env.has(name)) env.set(name, config[2] as string);
      }
    }
    if (words[at] === "-c" || words[at] === "-C") at++;
  }
  const sub = words[at] ?? "";
  const args = words.slice(at + 1);
  const noEditor = NO_OP_EDITOR.test(env.get("GIT_EDITOR") ?? "");

  if (sub === "rebase") {
    // `--exec` runs its own shell text: check it with the same rules.
    const nested = args.some((arg, i) => {
      const inline = /^--exec=(.*)$/s.exec(arg);
      const script = inline ? inline[1] : arg === "--exec" || arg === "-x" ? args[i + 1] : null;
      return script ? shellCommands(script).some((cmd) => opensEditor(cmd, true)) : false;
    });
    if (nested) return true;
    if (has(args, "--interactive", "--edit-todo") || args.includes("-i")) {
      return !(noEditor && NO_OP_EDITOR.test(env.get("GIT_SEQUENCE_EDITOR") ?? ""));
    }
    return has(args, "--continue") && !noEditor;
  }
  // Interactive prompts wait on a terminal no agent has; a no-op editor does not answer them.
  if (["add", "commit", "checkout", "restore", "reset", "stash"].includes(sub)) {
    if (has(args, "--patch") || args.includes("-p")) return true;
  }
  if (sub === "add") {
    return has(args, "--interactive", "-i") || (has(args, "--edit", "-e") && !noEditor);
  }
  if (noEditor) return false;
  // A bare name in a sentence is a noun; in a fenced block or after "run" it is a command.
  if (args.length === 0 && !ordered) return false;
  switch (sub) {
    case "commit":
      if (has(args, "--edit", "-e", "-c", "--reedit-message")) return true;
      if (args.some((arg) => /^--fixup=(amend|reword):/.test(arg))) return true;
      return !has(
        args,
        ...["--no-edit", "--message", "-m", "--file", "-F", "--reuse-message", "-C"],
        ...["--fixup", "--dry-run"],
      );
    case "merge":
      if (has(args, "--edit", "-e", "--continue")) return true;
      return !has(
        args,
        ...["--no-edit", "--message", "-m", "--file", "-F", "--ff-only", "--squash"],
        ...["--no-commit", "--abort", "--quit"],
      );
    case "revert":
      // `git revert -m` is the mainline parent number, not a message.
      if (has(args, "--edit", "-e", "--continue")) return true;
      return !has(args, "--no-edit", "--no-commit", "-n", "--abort", "--quit", "--skip");
    case "cherry-pick":
      return has(args, "--edit", "-e", "--continue");
    case "pull":
      if (has(args, "--edit", "-e")) return true;
      return !has(args, "--ff-only", "--rebase", "-r", "--no-edit", "--squash", "--no-commit");
    case "tag":
      if (has(args, "--edit", "-e")) return true;
      return has(args, "--annotate", "-a", "--sign", "-s") && !has(args, "--message", "-m", "-F");
    case "config":
      return has(args, "--edit", "-e") || args[0] === "edit";
    case "branch":
      return has(args, "--edit-description");
    default:
      return false;
  }
}

/** Stands for a code span already read, so a negation can reach a list of spans. */
const SPAN = "\u2400";
const FORBIDDEN = new RegExp(
  `\\b(?:never|do not|don't|must not|cannot|instead of|rather than)(?: (?:use|run|call|type|tell the agent to))?(?: a| the)?(?: ?${SPAN},?(?: (?:or|and|nor))?)* ?$`,
  "i",
);

/** Every git command in the markdown text that opens an editor. */
function editorForms(markdown: string): string[] {
  const found: string[] = [];
  const prose = markdown.replace(
    /^[ \t]*(```+|~~~+)[^\n]*\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm,
    (_block, _fence, body: string) => {
      for (const words of shellCommands(body)) {
        if (opensEditor(words, true)) found.push(words.join(" "));
      }
      return "\n";
    },
  );
  for (const line of prose.split("\n")) {
    let before = "";
    let end = 0;
    for (const span of line.matchAll(/`([^`]+)`/g)) {
      before += line.slice(end, span.index);
      end = span.index + span[0].length;
      const code = span[1] as string;
      const ordered = /\b(?:run|execute|use) $/i.test(before);
      const opens = shellCommands(code).some((words) => opensEditor(words, ordered));
      if (opens && !FORBIDDEN.test(before)) found.push(code);
      before += SPAN;
    }
    // Without backticks only the unmistakable form counts; the rest is ordinary prose.
    const plain = before + line.slice(end);
    for (const match of plain.matchAll(/\bgit rebase (?:-i|--interactive)\b/g)) {
      if (!FORBIDDEN.test(plain.slice(0, match.index))) found.push(match[0]);
    }
  }
  return found;
}

describe("git editor forms: the checker", () => {
  const opening = [
    "remove them (`git commit --amend` on the branch)",
    "`git rebase -i` for older ones",
    "`git rebase --interactive origin/staging`",
    "run git rebase -i on the branch",
    "then `git rebase --continue`",
    "`git add . && git rebase --continue`",
    "`GIT_EDITOR=vim git rebase --continue`",
    "`GIT_EDITOR=true git rebase -i HEAD~3`",
    "`git rebase --edit-todo`",
    "`git rebase --exec 'git commit --amend' origin/staging`",
    "`git commit --amend --reset-author`",
    "`git commit --amend --no-edit -e`",
    "`git commit -a`",
    "run `git commit`",
    "`git -C ../other commit --amend`",
    "`git merge --no-ff origin/staging`",
    "`git merge --continue`",
    "`git revert abc123`",
    "`git revert -m 1 abc123`",
    "`git cherry-pick --continue`",
    "`git pull origin main`",
    "`git tag -a v1.0.0`",
    "`git add -p`",
    "`git config --global --edit`",
    "Never skip the scan: run `git rebase -i`",
    "Do not merge over red, use `git commit --amend`",
    "```bash\ngit commit\n```",
    "   ```bash\n   git fetch origin\n   git rebase --continue # after the fix\n   ```",
  ];
  for (const text of opening) {
    it(`reports ${JSON.stringify(text)}`, () => {
      expect(editorForms(text)).toHaveLength(1);
    });
  }

  const quiet = [
    "`GIT_EDITOR=true git rebase --continue`",
    "`git -c core.editor=true rebase --continue`",
    "`GIT_EDITOR=true GIT_SEQUENCE_EDITOR=: git rebase -i --autosquash origin/staging`",
    "`git rebase --abort`",
    "`git rebase --exec 'git commit --amend --no-edit --reset-author' origin/staging`",
    '`git commit -m "fix: git rebase --continue in a message"`',
    '`git commit -am "x"`',
    "`git log -1 --format=%B | git commit --amend -F -`",
    "`git commit --amend --no-edit`",
    '`git merge --no-ff origin/staging -m "<message>"`',
    "`git merge --ff-only origin/main`",
    "`git merge-base --is-ancestor origin/staging origin/main`",
    "`git revert --no-edit -m 1 abc123`",
    "`git cherry-pick abc123`",
    "`git pull --ff-only origin staging`",
    '`git tag -a v1.0.0 -m "Release v1.0.0"`',
    '`git tag -l "v5*"`',
    "a `git merge` keeps both parents",
    "If pull requires merge or rebase, stop. Never the interactive rebase.",
    "never `git add -A`, `git add .` or `git commit -a`",
    "Never use `git rebase -i`",
    "do not run git rebase -i here",
    "Never tell the agent to `git merge origin/main` into staging",
    "```bash\n# git rebase -i would open an editor\ngit push -u origin staging\n```",
  ];
  for (const text of quiet) {
    it(`accepts ${JSON.stringify(text)}`, () => {
      expect(editorForms(text)).toEqual([]);
    });
  }
});

describe("docs-contract: git routines name no command that opens an editor", () => {
  for (const rel of SURFACES) {
    const path = resolve(repoRoot, rel);
    it.skipIf(FACTORY_ONLY.has(rel) && !existsSync(path))(rel, () => {
      expect(editorForms(readFileSync(path, "utf8"))).toEqual([]);
    });
  }

  it("the signature gate output names no interactive rebase", () => {
    const hook = readFileSync(resolve(repoRoot, "git-hooks/prepare-commit-msg"), "utf8");
    expect(hook).not.toMatch(/git rebase (?:-i|--interactive)\b/);
  });

  for (const rel of [".cursor/commands/git-staging.md", "autogit/gitupdate.md"]) {
    it(`${rel} gives the form for a rebase stopped on a conflict`, () => {
      expect(readFileSync(resolve(repoRoot, rel), "utf8")).toContain(
        "`GIT_EDITOR=true git rebase --continue`",
      );
    });
  }
});

/** The command the routine gives to strip agent lines from the outgoing commit messages. */
function stripRecipe(rel: string): string {
  const spans = [...readFileSync(resolve(repoRoot, rel), "utf8").matchAll(/`([^`\n]+)`/g)]
    .map((span) => span[1] as string)
    .filter((code) => code.startsWith("git rebase") && code.includes("prepare-commit-msg"));
  expect(spans, `${rel}: strip command`).toHaveLength(1);
  return spans[0] as string;
}

describe.skipIf(process.platform === "win32")("strip command of the signature gate", () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;

  const run = (command: string, args: string[], extra: NodeJS.ProcessEnv = {}, input = "") =>
    spawnSync(command, args, {
      cwd: dir,
      env: { ...env, ...extra },
      input,
      encoding: "utf8",
      timeout: 30_000,
    });
  const git = (args: string[], extra: NodeJS.ProcessEnv = {}, input = "") => {
    const res = run("git", args, extra, input);
    expect(res.status, `git ${args.join(" ")}: ${res.stderr}`).toBe(0);
    return res.stdout;
  };
  const commit = (file: string, day: number, message: string) => {
    writeFileSync(join(dir, file), `${file}\n`);
    git(["add", file]);
    const author = {
      GIT_AUTHOR_NAME: `Dev ${file}`,
      GIT_AUTHOR_EMAIL: `${file}@example.com`,
      GIT_AUTHOR_DATE: `2026-01-0${day}T10:00:00+0000`,
    };
    git(["commit", "-q", "-F", "-"], author, message);
  };

  beforeEach(() => {
    dir = makeTempDirSync("git-editor-forms-");
    const outer = /^(GIT_.*|EDITOR|VISUAL)$/;
    env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !outer.test(name)));
    env.GIT_CONFIG_GLOBAL = "/dev/null";
    env.GIT_CONFIG_NOSYSTEM = "1";
    git(["init", "-q", "-b", "staging", "."]);
    git(["config", "user.name", "Operator"]);
    git(["config", "user.email", "operator@example.com"]);
    // Any editor call leaves a trace and fails the command.
    git(["config", "core.editor", "touch .git/editor-opened; false"]);
    git(["config", "sequence.editor", "touch .git/editor-opened; false"]);
    mkdirSync(join(dir, "git-hooks"));
    copyFileSync(
      resolve(repoRoot, "git-hooks/prepare-commit-msg"),
      join(dir, "git-hooks/prepare-commit-msg"),
    );
    git(["add", "."]);
    git(["commit", "-q", "-m", "chore: base"]);
  });

  it("is the same command in both routines", () => {
    expect(stripRecipe("autogit/gitupdate.md")).toBe(
      stripRecipe(".cursor/commands/git-staging.md"),
    );
  });

  it("strips older commits, keeps authors, contents and merges, opens no editor", () => {
    git(["switch", "-q", "-c", "work"]);
    commit(
      "one",
      1,
      'feat: one\n\nBody "quoted" $x\n#12 stays\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n',
    );
    git(["switch", "-q", "staging"]);
    commit("upstream", 2, "feat: upstream\n");
    git(["switch", "-q", "work"]);
    git(["merge", "-q", "--no-edit", "staging"]);
    commit("two", 3, "fix: two\n\nCo-authored-by: Ana <ana@example.com>\n");
    git(["commit", "-q", "--allow-empty", "-m", "chore: empty"]);
    commit("three", 4, "feat: three\n\nClaude-Session: https://claude.ai/code/x\n");
    // staging moved on with a conflicting change: the command must not replay the branch onto it.
    git(["switch", "-q", "staging"]);
    appendFileSync(join(dir, "one"), "other\n");
    git(["add", "one"]);
    git(["commit", "-q", "-m", "feat: conflicting"]);
    git(["update-ref", "refs/remotes/origin/staging", "staging"]);
    git(["switch", "-q", "work"]);

    const shape = () => git(["log", "--format=%an|%ae|%at|%T|%s", "origin/staging..HEAD"]);
    const scan = () => {
      const messages = git(["log", "origin/staging..HEAD", "--format=%B"]);
      return run("sh", ["git-hooks/prepare-commit-msg", "--check", "-"], {}, messages).status;
    };
    const before = shape();
    expect(scan()).toBe(1);

    const res = run("sh", ["-c", stripRecipe(".cursor/commands/git-staging.md")]);
    expect(res.status, res.stderr).toBe(0);

    expect(scan()).toBe(0);
    expect(shape()).toBe(before);
    expect(git(["diff", "@{1}"])).toBe("");
    expect(git(["log", "--format=%B", "--grep=^feat: one$", "-1"]).trim()).toBe(
      'feat: one\n\nBody "quoted" $x\n#12 stays',
    );
    expect(git(["log", "--format=%B", "--grep=^fix: two$", "-1"])).toContain(
      "Co-authored-by: Ana <ana@example.com>",
    );
    expect(existsSync(join(dir, ".git/editor-opened"))).toBe(false);
  });
});
