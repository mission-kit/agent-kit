import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeTempDirSync } from "../test-support/temp-dir.js";
import { findMainCheckout } from "./main-checkout.js";

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    stdio: "pipe",
  });
}

describe("findMainCheckout", () => {
  it("answers the main checkout from a subfolder and from a linked worktree", () => {
    const dir = realpathSync(makeTempDirSync("ak-main-checkout-"));
    const repo = path.join(dir, "repo");
    mkdirSync(path.join(repo, "a", "b"), { recursive: true });
    git(repo, "init", "-q");
    git(repo, "commit", "-q", "--allow-empty", "-m", "init");
    git(repo, "worktree", "add", "-q", path.join(dir, "linked"));
    expect(findMainCheckout(path.join(repo, "a", "b"))).toBe(repo);
    expect(findMainCheckout(path.join(dir, "linked"))).toBe(repo);
  });

  it("answers the top folder when the shared git folder is elsewhere or unreadable", () => {
    const dir = realpathSync(makeTempDirSync("ak-main-checkout-"));
    git(dir, "init", "-q", "--separate-git-dir", path.join(dir, "store"), path.join(dir, "repo"));
    expect(findMainCheckout(path.join(dir, "repo"))).toBe(path.join(dir, "repo"));
    const broken = path.join(dir, "broken");
    mkdirSync(broken);
    writeFileSync(path.join(broken, ".git"), "nothing useful\n");
    expect(findMainCheckout(broken)).toBe(broken);
  });
});
