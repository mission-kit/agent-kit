import { execFileSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import { stagingMergeRouteLines, stagingMergeWaitsForPerson } from "./staging-merge-route.js";

async function put(root: string, rel: string, text: string): Promise<void> {
  await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await writeFile(path.join(root, rel), text, "utf8");
}

/** A repository with the staging routine and a local `origin/staging` ref. */
async function repo(): Promise<string> {
  const root = await makeTempDir("agent-kit-merge-route-");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
      cwd: root,
      stdio: "pipe",
    });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "--no-verify", "-m", "chore: start");
  git("update-ref", "refs/remotes/origin/staging", "HEAD");
  await put(root, "autogit/gitupdate.md", "# routine\n");
  return root;
}

const CONTEXT = ".cursor/project-context.md";

describe("stagingMergeWaitsForPerson", () => {
  it("is true until the repository has the workflow or a written route", async () => {
    const root = await repo();
    expect(await stagingMergeWaitsForPerson(root)).toBe(true);

    await put(root, CONTEXT, "# Context\n\n## Staging merge route\n\n## Next\n\ntext\n");
    expect(await stagingMergeWaitsForPerson(root), "empty section").toBe(true);

    await put(root, CONTEXT, "## Staging merge route\n\nA person merges.\n");
    expect(await stagingMergeWaitsForPerson(root)).toBe(false);

    await rm(path.join(root, CONTEXT));
    await put(root, ".github/workflows/staging-merge.yml", "name: Staging merge\n");
    expect(await stagingMergeWaitsForPerson(root)).toBe(false);
  });

  it("is false without the routine or without origin/staging", async () => {
    const root = await repo();
    execFileSync("git", ["update-ref", "-d", "refs/remotes/origin/staging"], { cwd: root });
    expect(await stagingMergeWaitsForPerson(root)).toBe(false);
    expect(await stagingMergeWaitsForPerson(await makeTempDir("agent-kit-no-routine-"))).toBe(
      false,
    );
  });

  it("the doctor lines name the effect and each way out", () => {
    expect(stagingMergeRouteLines(false)).toEqual([]);
    const text = stagingMergeRouteLines(true).join("\n");
    expect(text).toContain("/run-plan-all");
    expect(text).toContain("## Staging merge route");
    expect(text).toContain("docs/server-side-staging-merge.md");
  });
});
