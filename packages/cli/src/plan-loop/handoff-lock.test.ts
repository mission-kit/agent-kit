import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import { HANDOFF_REL } from "../utils/kit-paths.js";
import { HandoffLockHeldError, withHandoffWriteLock } from "./handoff-lock.js";
import { type ClaimOwner, claimPaths, readClaims } from "./path-claims.js";

const A: ClaimOwner = { pid: 1001, start: null, sessionId: "sess-a" };
const B: ClaimOwner = { pid: 2002, start: null, sessionId: "sess-b" };
const C: ClaimOwner = { pid: 3003, start: null, sessionId: "sess-c" };
const alive = ({ pid }: { pid: number }) => [A.pid, B.pid, C.pid].includes(pid);
const probe = { alive };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let root: string;
let handoff: string;

beforeEach(async () => {
  root = await makeTempDir("ak-handoff-lock-");
  handoff = path.join(root, HANDOFF_REL);
  await mkdir(path.dirname(handoff), { recursive: true });
  await writeFile(handoff, "# Handoff\n", "utf8");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function appendLine(line: string): Promise<void> {
  const before = await readFile(handoff, "utf8");
  await sleep(40); // a slow read-modify-write: interleaving would lose a line
  await writeFile(handoff, `${before}${line}\n`, "utf8");
}

describe("withHandoffWriteLock", () => {
  it("runs the write under a claim on HANDOFF and releases it", async () => {
    let seen: string[] = [];
    await withHandoffWriteLock(
      root,
      async () => {
        seen = (await readClaims(root, probe)).map((e) => `${e.record?.path}:${e.record?.pid}`);
      },
      { owner: A, ancestors: new Set(), probe },
    );
    expect(seen).toEqual([`${HANDOFF_REL}:${A.pid}`]);
    expect(await readClaims(root, probe)).toEqual([]);
  });

  it("two concurrent writers do not lose a line", async () => {
    await Promise.all([
      withHandoffWriteLock(root, () => appendLine("- from A"), {
        owner: A,
        ancestors: new Set(),
        probe,
        waitMs: 5_000,
      }),
      withHandoffWriteLock(root, () => appendLine("- from B"), {
        owner: B,
        ancestors: new Set(),
        probe,
        waitMs: 5_000,
      }),
    ]);
    const text = await readFile(handoff, "utf8");
    expect(text).toContain("- from A\n");
    expect(text).toContain("- from B\n");
  });

  it("fails with the holder named when another live session keeps it past the wait", async () => {
    await claimPaths(root, [HANDOFF_REL], C, { probe });
    let ran = false;
    const err = await withHandoffWriteLock(
      root,
      async () => {
        ran = true;
      },
      { owner: A, ancestors: new Set(), probe, waitMs: 50 },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HandoffLockHeldError);
    expect((err as Error).message).toContain(
      `HANDOFF write lock held by pid ${C.pid}, session sess-c`,
    );
    expect(ran).toBe(false);
  });

  it("an ancestor's claim (the agent that ran this CLI) counts as ours and stays in place", async () => {
    await claimPaths(root, [".cursor"], C, { probe });
    let ran = false;
    await withHandoffWriteLock(
      root,
      async () => {
        ran = true;
      },
      { owner: A, ancestors: new Set([C.pid]), probe, waitMs: 0 },
    );
    expect(ran).toBe(true);
    expect((await readClaims(root, probe)).map((e) => e.record?.pid)).toEqual([C.pid]);
  });
});
