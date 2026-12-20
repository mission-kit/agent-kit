import { mkdir, readdir, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import { LOCK_STALE_MS, readLockOwner } from "../utils/dir-lock.js";
import {
  type ClaimOwner,
  type ClaimRecord,
  claimLockDir,
  claimPaths,
  claimPathsOverlap,
  claimsDir,
  decideClaimState,
  normalizeClaimPath,
  readClaims,
  readTakeovers,
  releaseClaims,
  sameClaimOwner,
} from "./path-claims.js";

const A: ClaimOwner = { pid: 1001, start: "s1001", sessionId: "sess-a" };
const B: ClaimOwner = { pid: 2002, start: "s2002", sessionId: "sess-b" };

function aliveSet(...owners: ClaimOwner[]) {
  return ({ pid, start }: { pid: number; start: string | null }) =>
    owners.some((o) => o.pid === pid && (start === null || o.start === start));
}

let root: string;

beforeEach(async () => {
  root = await makeTempDir("ak-claims-");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("normalizeClaimPath", () => {
  it("returns workspace-relative POSIX paths and . for the root", () => {
    expect(normalizeClaimPath(root, "packages/cli/src/")).toBe("packages/cli/src");
    expect(normalizeClaimPath(root, "./a/../b.ts")).toBe("b.ts");
    expect(normalizeClaimPath(root, ".")).toBe(".");
    expect(normalizeClaimPath(root, "x.ts", path.join(root, "pkg"))).toBe("pkg/x.ts");
    expect(normalizeClaimPath(root, path.join(root, "abs", "f.md"))).toBe("abs/f.md");
  });

  it("refuses paths outside the workspace and empty paths", () => {
    expect(() => normalizeClaimPath(root, "../elsewhere")).toThrow(/outside the workspace/);
    expect(() => normalizeClaimPath(root, "/etc/passwd")).toThrow(/outside the workspace/);
    expect(() => normalizeClaimPath(root, "  ")).toThrow(/Empty claim path/);
  });
});

describe("claimPathsOverlap", () => {
  it("matches prefixes in either direction on segment boundaries", () => {
    expect(claimPathsOverlap("packages/cli", "packages/cli/src/a.ts")).toBe(true);
    expect(claimPathsOverlap("packages/cli/src/a.ts", "packages/cli")).toBe(true);
    expect(claimPathsOverlap("a.ts", "a.ts")).toBe(true);
    expect(claimPathsOverlap(".", "anything")).toBe(true);
    expect(claimPathsOverlap("packages/cli", "packages/cli-foo")).toBe(false);
    expect(claimPathsOverlap("docs/a.md", "docs/b.md")).toBe(false);
  });
});

describe("sameClaimOwner", () => {
  const rec = (o: Partial<ClaimRecord>): ClaimRecord => ({
    version: 1,
    path: "x",
    pid: A.pid,
    start: A.start,
    sessionId: A.sessionId,
    uuid: "u",
    claimedAt: 0,
    updatedAt: 0,
    ...o,
  });

  it("needs the same pid; a shared session alone is not ownership", () => {
    expect(sameClaimOwner(rec({}), A)).toBe(true);
    expect(sameClaimOwner(rec({ pid: 3003 }), { ...A })).toBe(false);
    expect(sameClaimOwner(rec({ pid: B.pid, start: B.start }), { ...A, sessionId: "sess-a" })).toBe(
      false,
    );
  });

  it("rejects a reused pid (other start time) and a different session on the same pid", () => {
    expect(sameClaimOwner(rec({ start: "other" }), A)).toBe(false);
    expect(sameClaimOwner(rec({ sessionId: "sess-z" }), A)).toBe(false);
    expect(sameClaimOwner(rec({ sessionId: null }), A)).toBe(true);
  });
});

describe("decideClaimState", () => {
  const now = 10 * LOCK_STALE_MS;
  const record: ClaimRecord = {
    version: 1,
    path: "x",
    pid: A.pid,
    start: A.start,
    sessionId: A.sessionId,
    uuid: "u",
    claimedAt: now,
    updatedAt: now,
  };

  it("a dead owner pid is stale at once, even with a fresh mtime", () => {
    const state = decideClaimState(record, now, { now, alive: () => false });
    expect(state).toEqual({ kind: "stale", reason: `owner pid ${A.pid} is gone` });
  });

  it("a live owner is live until both updatedAt and mtime pass the stale window", () => {
    const alive = () => true;
    const old = now - LOCK_STALE_MS - 1;
    expect(decideClaimState({ ...record, updatedAt: old }, now, { now, alive }).kind).toBe("live");
    expect(decideClaimState({ ...record, updatedAt: old }, old, { now, alive }).kind).toBe("stale");
  });

  it("a missing owner file waits for the mtime gate", () => {
    expect(decideClaimState(null, now, { now, alive: () => true }).kind).toBe("live");
    expect(decideClaimState(null, now - LOCK_STALE_MS - 1, { now, alive: () => true })).toEqual({
      kind: "stale",
      reason: "unreadable owner file",
    });
  });
});

describe("claimPaths / releaseClaims / readClaims", () => {
  it("stores one flat lock dir per path with the dir-lock owner shape plus the claim", async () => {
    const res = await claimPaths(root, ["packages/cli/src/commands"], A, {
      probe: { alive: aliveSet(A) },
    });
    expect(res).toMatchObject({ ok: true, claimed: ["packages/cli/src/commands"] });
    const lockDir = claimLockDir(root, "packages/cli/src/commands");
    expect(path.dirname(lockDir)).toBe(claimsDir(root));
    const owner = await readLockOwner<ClaimRecord>(lockDir);
    expect(owner).toMatchObject({
      version: 1,
      path: "packages/cli/src/commands",
      pid: A.pid,
      start: A.start,
      sessionId: A.sessionId,
    });
    expect(typeof owner?.uuid).toBe("string");
    // The registry mutex is released after the write.
    expect((await readdir(claimsDir(root))).filter((n) => n.startsWith(".registry"))).toEqual([]);
  });

  it("refuses an overlapping claim of another live owner, naming the holder, and writes nothing", async () => {
    const alive = aliveSet(A, B);
    await claimPaths(root, ["packages/cli/src/commands"], A, { probe: { alive } });
    const res = await claimPaths(root, ["docs/x.md", "packages/cli/src/commands/queue.ts"], B, {
      probe: { alive },
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.conflicts).toEqual([
      {
        path: "packages/cli/src/commands/queue.ts",
        holder: expect.objectContaining({ pid: A.pid, path: "packages/cli/src/commands" }),
      },
    ]);
    // All or nothing: docs/x.md was not claimed either.
    const paths = (await readClaims(root, { alive })).map((e) => e.record?.path);
    expect(paths).toEqual(["packages/cli/src/commands"]);
  });

  it("an ancestor claim conflicts with a held file claim", async () => {
    const alive = aliveSet(A, B);
    await claimPaths(root, ["packages/cli/src/index.ts"], A, { probe: { alive } });
    const res = await claimPaths(root, ["packages"], B, { probe: { alive } });
    expect(res.ok).toBe(false);
  });

  it("non-overlapping claims of two owners coexist", async () => {
    const alive = aliveSet(A, B);
    await claimPaths(root, ["packages/cli"], A, { probe: { alive } });
    const res = await claimPaths(root, ["packages/cli-foo", "docs"], B, { probe: { alive } });
    expect(res.ok).toBe(true);
    expect((await readClaims(root, { alive })).length).toBe(3);
  });

  it("re-claim by the same owner refreshes instead of conflicting", async () => {
    const alive = aliveSet(A);
    await claimPaths(root, ["a"], A, { probe: { alive } });
    const before = await readLockOwner<ClaimRecord>(claimLockDir(root, "a"));
    await new Promise((r) => setTimeout(r, 5));
    const res = await claimPaths(root, ["a", "a/b.ts"], A, { probe: { alive } });
    expect(res).toMatchObject({ ok: true, refreshed: ["a"], claimed: ["a/b.ts"] });
    const after = await readLockOwner<ClaimRecord>(claimLockDir(root, "a"));
    expect(after?.uuid).toBe(before?.uuid);
    expect(after?.claimedAt).toBe(before?.claimedAt);
    expect((after?.updatedAt ?? 0) > (before?.updatedAt ?? 0)).toBe(true);
  });

  it("reclaims a dead owner's overlapping claim and reports it", async () => {
    await claimPaths(root, ["src"], A, { probe: { alive: aliveSet(A) } });
    // A is gone now; B claims a path under A's claim.
    const res = await claimPaths(root, ["src/x.ts"], B, { probe: { alive: aliveSet(B) } });
    expect(res).toMatchObject({ ok: true, claimed: ["src/x.ts"] });
    if (!res.ok) return;
    expect(res.reclaimed.map((r) => [r.path, r.pid])).toEqual([["src", A.pid]]);
    const paths = (await readClaims(root, { alive: aliveSet(B) })).map((e) => e.record?.path);
    expect(paths).toEqual(["src/x.ts"]);
  });

  it("reclaims a live but silent owner after the stale window", async () => {
    const alive = aliveSet(A, B);
    await claimPaths(root, ["src"], A, { probe: { alive } });
    const lockDir = claimLockDir(root, "src");
    const old = (Date.now() - LOCK_STALE_MS - 60_000) / 1000;
    await utimes(lockDir, old, old);
    const later = Date.now() + LOCK_STALE_MS + 60_000;
    const res = await claimPaths(root, ["src"], B, { probe: { alive, now: later } });
    expect(res).toMatchObject({ ok: true, claimed: ["src"] });
  });

  it("--list reports stale claims without removing them", async () => {
    await claimPaths(root, ["src"], A, { probe: { alive: aliveSet(A) } });
    const entries = await readClaims(root, { alive: () => false });
    expect(entries.map((e) => e.state)).toEqual([
      { kind: "stale", reason: `owner pid ${A.pid} is gone` },
    ]);
    expect((await readClaims(root, { alive: aliveSet(A) })).length).toBe(1);
  });

  it("release frees only the owner's claims; another owner's path is reported, not removed", async () => {
    const alive = aliveSet(A, B);
    await claimPaths(root, ["a", "b"], A, { probe: { alive } });
    await claimPaths(root, ["c"], B, { probe: { alive } });
    const res = await releaseClaims(root, ["a", "c", "missing"], A, { probe: { alive } });
    expect(res).toEqual({
      released: ["a"],
      notOwned: [{ path: "c", holder: expect.objectContaining({ pid: B.pid }) }],
      missing: ["missing"],
    });
    const all = await releaseClaims(root, null, A, { probe: { alive } });
    expect(all.released).toEqual(["b"]);
    const left = (await readClaims(root, { alive })).map((e) => e.record?.path);
    expect(left).toEqual(["c"]);
  });

  it("ignores stray files and the registry lock when listing", async () => {
    await mkdir(claimsDir(root), { recursive: true });
    await writeFile(path.join(claimsDir(root), "note.txt"), "x");
    await mkdir(path.join(claimsDir(root), ".registry.lock"));
    expect(await readClaims(root)).toEqual([]);
  });

  it("serializes concurrent overlapping claims: exactly one owner wins", async () => {
    const alive = aliveSet(A, B);
    const [ra, rb] = await Promise.all([
      claimPaths(root, ["pkg"], A, { probe: { alive } }),
      claimPaths(root, ["pkg/file.ts"], B, { probe: { alive } }),
    ]);
    expect([ra.ok, rb.ok].filter(Boolean)).toHaveLength(1);
  });
});

describe("claimPaths waitMs", () => {
  it("waits for the holder to release, then claims", async () => {
    const alive = aliveSet(A, B);
    await claimPaths(root, ["a"], A, { probe: { alive } });
    setTimeout(() => {
      void releaseClaims(root, null, A, { probe: { alive } });
    }, 200);
    const res = await claimPaths(root, ["a/b"], B, { probe: { alive }, waitMs: 5_000 });
    expect(res).toMatchObject({ ok: true, claimed: ["a/b"] });
  });

  it("returns the last refusal when the wait runs out", async () => {
    const alive = aliveSet(A, B);
    await claimPaths(root, ["a"], A, { probe: { alive } });
    const t0 = Date.now();
    const res = await claimPaths(root, ["a"], B, { probe: { alive }, waitMs: 300 });
    expect(res.ok).toBe(false);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
  });
});

describe("takeover record", () => {
  it("records who took which path from which stale owner, and when", async () => {
    await claimPaths(root, ["src"], A, { probe: { alive: aliveSet(A) } });
    await claimPaths(root, ["src/x.ts"], B, { probe: { alive: aliveSet(B), now: 1_000_000 } });
    expect(await readTakeovers(root)).toEqual([
      {
        at: new Date(1_000_000).toISOString(),
        path: "src",
        reason: `owner pid ${A.pid} is gone`,
        from: { pid: A.pid, sessionId: A.sessionId, updatedAt: expect.any(String) },
        to: { pid: B.pid, sessionId: B.sessionId, paths: ["src/x.ts"] },
      },
    ]);
    // The log is not a claim.
    expect((await readClaims(root, { alive: aliveSet(B) })).map((e) => e.record?.path)).toEqual([
      "src/x.ts",
    ]);
  });

  it("reads nothing when no takeover happened", async () => {
    expect(await readTakeovers(root)).toEqual([]);
  });
});
