import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SECRET_PATTERNS } from "../invariants/secrets-scan.js";
import { SHELL_DENY_RULES } from "../invariants/shell-guard.js";
import {
  evaluateGuardShell,
  type GuardShellDeps,
  guardCommand,
  runGuardShellHook,
} from "./guard.js";

/**
 * These tests exist so the advertised sentences stay derived from the invariants
 * instead of asserted next to them (`errors/2026-08-14_guard-secrets-scope-vs-claims`).
 */

type MetaLike = { meta?: { description?: string } };

function subDescription(name: string): string {
  const subs = guardCommand.subCommands as unknown as Record<string, MetaLike> | undefined;
  return subs?.[name]?.meta?.description ?? "";
}

describe("guard shell help text matches SHELL_DENY_RULES", () => {
  const description = subDescription("shell");

  it("does not claim a general destructive deny-list", () => {
    expect(description).not.toMatch(/destructive deny-list/i);
    expect(description).toMatch(/git-workflow/i);
    expect(description).toMatch(/protected-branch/i);
  });

  // ADR 2026-07-29_cli-invariants-thin-hook-adapters, amended 2026-09-11,
  // 2026-10-19 and 2026-10-24: the guard is git-scoped by default, with two named, deliberate
  // exceptions (`public-repo-direct-write`, which also denies `gh pr
  // create|merge`, and `pr-merge-protected-base`, the base check behind the
  // Claude merge allow rows). A new rule must be either `git-`-prefixed or
  // explicitly added to GIT_SCOPE_EXCEPTIONS below — never silently widen scope.
  const GIT_SCOPE_EXCEPTIONS = new Map([
    ["public-repo-direct-write", "repo"],
    ["pr-merge-protected-base", "merge"],
  ]);

  it("ships only git-scoped rules plus the named exceptions", () => {
    expect(SHELL_DENY_RULES).toHaveLength(9);
    for (const rule of SHELL_DENY_RULES) {
      expect(rule.id.startsWith("git-") || GIT_SCOPE_EXCEPTIONS.has(rule.id)).toBe(true);
    }
  });

  it("names every rule family it actually enforces", () => {
    // Derived from the rule ids: git-checkout-path, git-restore, git-reset-hard,
    // git-clean-fd, public-repo-direct-write, git-push-main, git-push-force,
    // git-push-no-verify. A new rule family
    // must reach the help sentence.
    const families = SHELL_DENY_RULES.map(
      (rule) => GIT_SCOPE_EXCEPTIONS.get(rule.id) ?? rule.id.split("-")[1],
    );
    for (const family of families) {
      expect(description.toLowerCase()).toContain(family);
    }
  });
});

describe("evaluateGuardShell git helper gating", () => {
  function spyDeps() {
    const calls: string[] = [];
    const deps: GuardShellDeps = {
      detectCurrentBranch: async (cwd) => {
        calls.push(`branch:${cwd}`);
        return "main";
      },
      detectRemotes: async (cwd) => {
        calls.push(`remotes:${cwd}`);
        return { origin: "git@github.com:example/repo.git" };
      },
      resolvePrBase: async (target, cwd) => {
        calls.push(`base:${target.forge}:${target.selector ?? ""}:${cwd}`);
        return target.selector === "7" ? "main" : "staging";
      },
    };
    return { calls, deps };
  }

  it("makes zero git helper calls for a non-git command", async () => {
    const { calls, deps } = spyDeps();
    const result = await evaluateGuardShell("rm -rf dist && ls -la", "/tmp/x", deps);
    expect(result.permission).toBe("allow");
    expect(calls).toEqual([]);
  });

  it("passes the payload cwd to both helpers for a git command", async () => {
    const { calls, deps } = spyDeps();
    const result = await evaluateGuardShell("git push", "/tmp/repo", deps);
    expect(calls.sort()).toEqual(["branch:/tmp/repo", "remotes:/tmp/repo"]);
    expect(result.permission).toBe("deny");
  });

  it("resolves the base of each PR/MR merge and only then evaluates", async () => {
    const { calls, deps } = spyDeps();
    const staging = await evaluateGuardShell("gh pr merge 12 --merge", "/tmp/repo", deps);
    expect(staging.permission).toBe("allow");
    expect(calls).toContain("base:github:12:/tmp/repo");
    const main = await evaluateGuardShell("gh pr merge 7 --squash", "/tmp/repo", deps);
    expect(main.rule).toBe("pr-merge-protected-base");
    const gitlab = await evaluateGuardShell("glab mr merge 7", "/tmp/repo", deps);
    expect(gitlab.rule).toBe("pr-merge-protected-base");
  });

  it("denies a merge whose base cannot be resolved", async () => {
    const { deps } = spyDeps();
    const result = await evaluateGuardShell("gh pr merge 12", "/tmp/repo", {
      ...deps,
      resolvePrBase: async () => null,
    });
    expect(result.rule).toBe("pr-merge-protected-base");
  });

  it("denies a merge behind a head it cannot parse, with no base to resolve", async () => {
    const { calls, deps } = spyDeps();
    for (const cmd of [
      "for n in 31 32; do gh pr merge $n -R acme/app --merge; done",
      "echo 12 | xargs -n1 gh pr merge",
      "bash -c 'gh pr merge $n'",
    ]) {
      const result = await evaluateGuardShell(cmd, "/tmp/repo", deps);
      expect(result.permission, cmd).toBe("deny");
      expect(result.rule, cmd).toBe("pr-merge-protected-base");
    }
    expect(calls.some((c) => c.startsWith("base:"))).toBe(false);
  });

  it("resolves the base of a literal merge behind a reserved word or inside sh -c", async () => {
    const { calls, deps } = spyDeps();
    for (const [cmd, permission] of [
      ["if true; then gh pr merge 12; fi", "allow"],
      ["bash -c 'gh pr merge 12'", "allow"],
      ["! glab mr merge 12", "allow"],
      ["for n in 1; do gh pr merge 7; done", "deny"],
    ] as const) {
      const result = await evaluateGuardShell(cmd, "/tmp/repo", deps);
      expect(result.permission, cmd).toBe(permission);
    }
    expect(calls.filter((c) => c.startsWith("base:"))).toHaveLength(4);
  });

  it("denies a selector the forge cannot read, such as a quoted variable", async () => {
    const { deps } = spyDeps();
    const result = await evaluateGuardShell('gh pr merge "$PR"', "/tmp/repo", {
      ...deps,
      resolvePrBase: async (target) => (/^\d+$/.test(target.selector ?? "") ? "staging" : null),
    });
    expect(result.rule).toBe("pr-merge-protected-base");
  });

  it("resolves no base for commands that merge nothing", async () => {
    const { calls, deps } = spyDeps();
    await evaluateGuardShell("gh pr view 12 && git push origin feat/x", "/tmp/repo", deps);
    expect(calls.some((c) => c.startsWith("base:"))).toBe(false);
  });
});

describe("evaluateGuardShell public-repo push from another directory", () => {
  // Regression (2026-12-20): a worker ran `cd <fresh clone of the public repo> && git push
  // origin <branch>`; remotes were read in the hook cwd (the private factory), so the push
  // was allowed, and the fresh clone carried no pre-push hook.
  const PRIVATE = "git@github.com:agent-kit-startup/agent-kit-dev.git";
  const PUBLIC = "https://github.com/mission-kit/agent-kit.git";
  function deps(dirs: Record<string, Record<string, string> | undefined>): GuardShellDeps {
    return {
      detectCurrentBranch: async () => "feat/x",
      detectRemotes: async (cwd) => dirs[cwd],
      resolvePrBase: async () => "staging",
      isDirectory: (p) => p in dirs,
    };
  }
  const dirs = {
    "/repo": { origin: PRIVATE },
    "/tmp/t6-public/agent-kit": { origin: PUBLIC },
    "/tmp/t6-public": undefined,
    "/repo/packages/cli": { origin: PRIVATE },
  };

  it("denies the incident command: cd into a public clone, then push origin", async () => {
    const cmd =
      "cd /tmp/t6-public/agent-kit && git commit -q -s -m 'fix' && git push -q -u origin fix/skill-category-data-153 2>&1 | grep -v remote";
    const r = await evaluateGuardShell(cmd, "/repo", deps(dirs));
    expect(r.permission).toBe("deny");
    expect(r.rule).toBe("public-repo-direct-write");
  });

  it("denies relative cd, git -C and a bare push into the public clone", async () => {
    for (const cmd of [
      "cd /tmp/t6-public && cd agent-kit && git push origin x",
      "git -C /tmp/t6-public/agent-kit push origin x",
      'cd "/tmp/t6-public/agent-kit" && git push',
      "bash -c 'cd /tmp/t6-public/agent-kit && git push origin x'",
    ]) {
      const r = await evaluateGuardShell(cmd, "/repo", deps(dirs));
      expect(r.rule, cmd).toBe("public-repo-direct-write");
    }
  });

  it("fails closed when the push follows a directory it cannot resolve", async () => {
    for (const cmd of [
      "git clone -q https://github.com/someone/fork.git /tmp/new && cd /tmp/new && git push origin x",
      'cd "$WT" && git push origin x',
      "cd $(mktemp -d) && git push origin x",
    ]) {
      const r = await evaluateGuardShell(cmd, "/repo", deps(dirs));
      expect(r.rule, cmd).toBe("public-repo-direct-write");
      expect(r.agent_message, cmd).toContain("literal path");
    }
  });

  it("allows pushes whose directories resolve to the private factory", async () => {
    for (const cmd of [
      "git push -u origin HEAD",
      "cd /repo/packages/cli && pnpm build && cd /repo && git push -u origin feat/x",
      "git -C /repo push origin feat/x",
      "cd /tmp/does-not-exist && ls",
      "cd /tmp/t6-public/agent-kit && git log --oneline -1",
    ]) {
      const r = await evaluateGuardShell(cmd, "/repo", deps(dirs));
      expect(r.permission, cmd).toBe("allow");
    }
  });

  it("resolves quoted cd paths instead of failing closed on them", async () => {
    for (const cmd of [
      'cd "/repo" && git push -u origin feat/x',
      "cd '/repo' && git push -u origin feat/x",
      "cd \"/repo/packages/cli\" && cd '/repo' && git push",
    ]) {
      const r = await evaluateGuardShell(cmd, "/repo", deps(dirs));
      expect(r.permission, cmd).toBe("allow");
    }
    const pub = await evaluateGuardShell(
      'cd "/tmp/t6-public/agent-kit" && git push origin x',
      "/repo",
      deps(dirs),
    );
    expect(pub.rule).toBe("public-repo-direct-write");
    expect(pub.agent_message).not.toContain("literal path");
  });

  it("reads --git-dir and --work-tree values as push directories", async () => {
    for (const cmd of [
      "git --git-dir=/tmp/t6-public/agent-kit push origin x",
      "git --work-tree /tmp/t6-public/agent-kit push origin x",
    ]) {
      const r = await evaluateGuardShell(cmd, "/repo", deps(dirs));
      expect(r.rule, cmd).toBe("public-repo-direct-write");
    }
  });

  it("denies a push to a remote added in the same command for the public slug", async () => {
    const cmd = "git remote add pub https://github.com/mission-kit/agent-kit.git && git push pub x";
    expect((await evaluateGuardShell(cmd, "/repo", deps(dirs))).rule).toBe(
      "public-repo-direct-write",
    );
  });

  it("keeps a consumer repository out of the fail-closed path", async () => {
    const consumer = deps({ "/app": { origin: "git@github.com:acme/app.git" } });
    for (const cmd of ['cd "$WT" && git push origin x', "cd /tmp/new && git push -u origin x"]) {
      expect((await evaluateGuardShell(cmd, "/app", consumer)).permission, cmd).toBe("allow");
    }
  });

  it("allows an explicit non-public URL even after an unresolved cd", async () => {
    const cmd = 'cd "$WT" && git push git@github.com:agent-kit-startup/agent-kit-dev.git feat/x';
    expect((await evaluateGuardShell(cmd, "/repo", deps(dirs))).permission).toBe("allow");
  });
});

describe("runGuardShellHook --format claude (PreToolUse)", () => {
  const featureBranchDeps = {
    detectCurrentBranch: async () => "feat/x",
    detectRemotes: async () => ({ origin: "git@github.com:example/repo.git" }),
    resolvePrBase: async () => "staging",
  };
  const claudeStdin = (command: string) => async () => ({
    session_id: "s",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
    cwd: "/tmp/repo",
  });

  // A host-level ALLOW_MAIN_PUSH=1 would turn the deny cases into allows.
  beforeEach(() => {
    vi.stubEnv("ALLOW_MAIN_PUSH", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("denies git push origin main on a feature branch with a GitHub remote", async () => {
    const out = await runGuardShellHook("claude", {
      ...featureBranchDeps,
      readStdin: claudeStdin("git push origin main"),
    });
    const parsed = JSON.parse(out);
    expect(Object.keys(parsed.hookSpecificOutput)).toHaveLength(3);
    expect(parsed.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(parsed.hookSpecificOutput.permissionDecisionReason).toContain("git-push-main");
  });

  it("denies a force push to main even with ALLOW_MAIN_PUSH=1", async () => {
    const out = await runGuardShellHook("claude", {
      ...featureBranchDeps,
      readStdin: claudeStdin("ALLOW_MAIN_PUSH=1 git push --force origin main"),
    });
    expect(JSON.parse(out).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("answers a forced push the same way in the cursor, claude, qwen and codex formats", async () => {
    vi.stubEnv("ALLOW_FORCE_PUSH", "");
    vi.stubEnv("ALLOW_TAG_FORCE", "");
    const run = async (format: "cursor" | "claude" | "qwen" | "codex", command: string) => {
      const payload =
        format === "cursor"
          ? { hook_event_name: "beforeShellExecution", command, cwd: "/tmp/repo" }
          : {
              hook_event_name: "PreToolUse",
              tool_name: format === "claude" ? "Bash" : "run_shell_command",
              tool_input: { command },
              cwd: "/tmp/repo",
            };
      const out = await runGuardShellHook(format, {
        ...featureBranchDeps,
        readStdin: async () => payload,
      });
      if (format === "cursor") {
        const { permission, rule } = JSON.parse(out);
        return permission === "deny" ? rule : permission;
      }
      if (!out) return "allow";
      const { hookSpecificOutput } = JSON.parse(out);
      expect(hookSpecificOutput.permissionDecision).toBe("deny");
      return /rule `([\w-]+)`/.exec(hookSpecificOutput.permissionDecisionReason)?.[1];
    };
    for (const format of ["cursor", "claude", "qwen", "codex"] as const) {
      const expected: Array<[string, string]> = [
        ["git push --force origin feat/x", "git-push-force"],
        ["git push --no-verify origin feat/x", "git-push-no-verify"],
        ["git push --force-with-lease --force-if-includes origin feat/x", "allow"],
        // Text that only quotes the command, and the documented tag push.
        ['git commit -m "docs: explain git push --force"', "allow"],
        ['echo "git push --force origin feat/x"', "allow"],
        ["ALLOW_TAG_FORCE=1 git push --force origin v7.0.1", "allow"],
      ];
      for (const [command, answer] of expected) {
        expect(await run(format, command), `${format}: ${command}`).toBe(answer);
      }
    }
  });

  it("answers Qwen Code the same way: a denied force push to main, silence for ls", async () => {
    const qwen = (command: string) =>
      runGuardShellHook("qwen", {
        ...featureBranchDeps,
        readStdin: async () => ({
          hook_event_name: "PreToolUse",
          tool_name: "run_shell_command",
          tool_input: { command, is_background: false },
          cwd: "/tmp/repo",
        }),
      });
    const { hookSpecificOutput } = JSON.parse(await qwen("git push --force origin main"));
    expect(hookSpecificOutput).toMatchObject({
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
    });
    expect(await qwen("ls")).toBe("");
  });

  it("allows ls with empty stdout", async () => {
    const out = await runGuardShellHook("claude", {
      ...featureBranchDeps,
      readStdin: claudeStdin("ls"),
    });
    expect(out).toBe("");
  });

  it("fails open when a git dep throws", async () => {
    const out = await runGuardShellHook("claude", {
      detectCurrentBranch: async () => {
        throw new Error("git exploded");
      },
      detectRemotes: featureBranchDeps.detectRemotes,
      readStdin: claudeStdin("git push origin main"),
    });
    expect(out).toBe("");
    expect(out).not.toContain("deny");
  });

  it("fails open on empty stdin or a stdin read that throws", async () => {
    expect(
      await runGuardShellHook("claude", { ...featureBranchDeps, readStdin: async () => ({}) }),
    ).toBe("");
    const out = await runGuardShellHook("claude", {
      ...featureBranchDeps,
      readStdin: async () => {
        throw new SyntaxError("bad json");
      },
    });
    expect(out).toBe("");
  });

  it("allows ALLOW_MAIN_PUSH=1 git push origin main (Cursor parity)", async () => {
    const command = "ALLOW_MAIN_PUSH=1 git push origin main";
    const claude = await runGuardShellHook("claude", {
      ...featureBranchDeps,
      readStdin: claudeStdin(command),
    });
    expect(claude).toBe("");
    const cursor = await runGuardShellHook("cursor", {
      ...featureBranchDeps,
      readStdin: async () => ({ command, cwd: "/tmp/repo" }),
    });
    expect(JSON.parse(cursor).permission).toBe("allow");
  });

  it("keeps cursor output identical to JSON.stringify(evaluateGuardShell)", async () => {
    for (const command of ["git push origin main", "ls", "git reset --hard"]) {
      const expected = JSON.stringify(
        await evaluateGuardShell(command, "/tmp/repo", featureBranchDeps),
      );
      const viaStdin = await runGuardShellHook(undefined, {
        ...featureBranchDeps,
        readStdin: async () => ({ command, cwd: "/tmp/repo" }),
      });
      const viaFlag = await runGuardShellHook("cursor", {
        ...featureBranchDeps,
        command,
        cwd: "/tmp/repo",
      });
      expect(viaStdin).toBe(expected);
      expect(viaFlag).toBe(expected);
    }
  });

  it("cursor path ignores tool_input and still reads the top-level command", async () => {
    const out = await runGuardShellHook("cursor", {
      ...featureBranchDeps,
      readStdin: async () => ({ tool_input: { command: "git push origin main" } }),
    });
    expect(JSON.parse(out).permission).toBe("allow");
  });
});

describe("guard prompt help text matches the scan posture", () => {
  const description = subDescription("prompt");

  it("stays advisory / fail-open in the sentence, as the hook is", () => {
    expect(description).toMatch(/advisory/i);
    expect(description).toMatch(/fail-open/i);
  });

  it("has a non-empty pattern set behind the sentence", () => {
    expect(SECRET_PATTERNS.length).toBeGreaterThan(0);
  });
});
