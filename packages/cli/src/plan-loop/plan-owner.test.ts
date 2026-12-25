import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ensureMachineId, readMachineId } from "../installs/machine-id.js";
import { makeTempDirSync } from "../test-support/temp-dir.js";
import { LIVE_ROSTER_PARTIAL_NOTES, type LiveRoster, type LiveRosterRow } from "./live-roster.js";
import {
  appendOwnEvent,
  collectOwnersBlock,
  OWNER_REF_PREFIX,
  type OwnerContext,
  OwnerUndecidedError,
  OwnerUsageError,
  ownerRemoteAvailable,
  parseOwnerConfig,
  parseOwnerId,
  parseOwnerRecord,
  parsePlanName,
  parseTakeoverReason,
  readOwnerStatus,
  readOwners,
  renderOwnersBlock,
  rosterSession,
  setOwner,
} from "./plan-owner.js";

const PLAN = "demo-2026-12-24";
const REF = `${OWNER_REF_PREFIX}${PLAN}`;
const T0 = Date.parse("2026-12-24T10:00:00.000Z");
const HOUR = 3_600_000;
const MACHINE_A = "aaaaaaaa-0000-4000-8000-000000000001";
const MACHINE_B = "bbbbbbbb-0000-4000-8000-000000000002";

/** No user config, no repository inherited from a git hook that runs the suite. */
const ENV: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
for (const name of Object.keys(ENV)) {
  if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|PREFIX)$/.test(name)) {
    delete ENV[name];
  }
}
Object.assign(ENV, {
  GIT_AUTHOR_NAME: "Some Person",
  GIT_AUTHOR_EMAIL: "person@example.invalid",
  GIT_COMMITTER_NAME: "Some Person",
  GIT_COMMITTER_EMAIL: "person@example.invalid",
});

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", args, {
    cwd,
    env: ENV,
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

/** A bare remote with one commit on main. */
function makeRemote(): string {
  const dir = makeTempDirSync("ak-owner-");
  const src = path.join(dir, "src");
  git(dir, ["init", "-q", "-b", "main", src]);
  git(src, ["commit", "-q", "--allow-empty", "-m", "first"]);
  git(src, ["commit", "-q", "--allow-empty", "-m", "second"]);
  const bare = path.join(dir, "remote.git");
  git(dir, ["clone", "-q", "--bare", src, bare]);
  return bare;
}

function clone(bare: string, ...flags: string[]): string {
  const dir = path.join(makeTempDirSync("ak-owner-clone-"), "repo");
  git(path.dirname(dir), ["clone", "-q", ...flags, `file://${bare}`, dir]);
  return dir;
}

function context(root: string, over: Partial<OwnerContext> = {}): OwnerContext {
  return {
    root,
    config: parseOwnerConfig(null),
    machineId: MACHINE_A,
    sessionId: "sess-a",
    now: () => T0,
    env: ENV,
    ...over,
  };
}

/** Machine A and machine B, each with its own clone of one bare remote. */
function twoMachines() {
  const bare = makeRemote();
  const a = context(clone(bare));
  const b = context(clone(bare), { machineId: MACHINE_B, sessionId: "sess-b" });
  return { bare, a, b };
}

const tipOf = (bare: string) => git(bare, ["rev-parse", REF]);
const eventsOf = (bare: string) =>
  git(bare, ["log", "--reverse", "--format=%s", REF])
    .split("\n")
    .map((s) => s.replace("agent-kit owner: ", ""));

/** On `root`'s next push, the remote ref moves to `sha` after git read the old value. */
function moveRefDuringPush(root: string, bare: string, sha: string): void {
  const hook = path.join(root, ".git", "hooks", "pre-push");
  const done = path.join(root, ".git", "raced");
  writeFileSync(
    hook,
    `#!/bin/sh\n[ -e '${done}' ] && exit 0\n: > '${done}'\nunset GIT_DIR\ngit --git-dir='${bare}' update-ref ${REF} ${sha}\n`,
  );
  chmodSync(hook, 0o755);
}

/** Commit `body` as owner.json straight into the bare remote. */
function plant(bare: string, body: string, ref = REF): string {
  const blob = git(bare, ["hash-object", "-w", "--stdin"], body);
  const tree = git(bare, ["mktree"], `100644 blob ${blob}\towner.json\n`);
  const sha = git(bare, ["commit-tree", tree, "-m", "planted"]);
  git(bare, ["update-ref", ref, sha]);
  return sha;
}

async function statusOf(ctx: OwnerContext) {
  const [view] = await readOwnerStatus(ctx, PLAN);
  if (!view) throw new Error("no view");
  return view;
}

describe("owner record across two clones", () => {
  it("set on one machine reads as live, held and not self on the other", async () => {
    const { bare, a, b } = twoMachines();
    expect((await statusOf(a)).state).toBe("free");
    const set = await setOwner(a, PLAN, { todo: "p1" });
    expect(set).toMatchObject({ status: "written", view: { state: "live", self: true } });
    const seen = await statusOf(b);
    expect(seen).toMatchObject({
      state: "live",
      self: false,
      record: { event: "set", todo: "p1", sessionId: "sess-a", machineId: MACHINE_A },
    });
    const refused = await setOwner(b, PLAN, { takeoverReason: "want it" });
    expect(refused).toMatchObject({
      status: "held",
      conflictRecorded: false,
      view: { state: "live", record: { sessionId: "sess-a" } },
    });
    expect(eventsOf(bare)).toEqual(["set"]);
  });

  it("writes with the fixed identity in UTC and holds nothing personal", async () => {
    const { bare, a } = twoMachines();
    await setOwner(a, PLAN);
    expect(git(bare, ["log", "-1", "--format=%an|%ae|%cn|%ce|%ad", "--date=format:%z", REF])).toBe(
      "agent-kit owner|owner@agent-kit.invalid|agent-kit owner|owner@agent-kit.invalid|+0000",
    );
    const raw = git(bare, ["cat-file", "blob", `${REF}:owner.json`]);
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual(
      ["event", "heartbeatAt", "machineId", "plan", "sessionId", "setAt"].sort(),
    );
    expect(raw).not.toContain(a.root);
    expect(raw).not.toContain(os.hostname());
    expect(git(bare, ["ls-tree", "--name-only", REF])).toBe("owner.json");
  });

  it("leaves the clone's index, tree, branches, FETCH_HEAD and depth alone", async () => {
    const { a, b } = twoMachines();
    const refs = git(b.root, ["for-each-ref"]);
    await setOwner(a, PLAN);
    await appendOwnEvent({ ...a, now: () => T0 + 2 * HOUR }, PLAN, "heartbeat");
    await setOwner({ ...b, now: () => T0 + 80 * HOUR }, PLAN, { takeoverReason: "no heartbeat" });
    expect(git(b.root, ["for-each-ref"])).toBe(refs);
    expect(git(b.root, ["status", "--porcelain"])).toBe("");
    expect(git(b.root, ["rev-parse", "--is-shallow-repository"])).toBe("false");
    expect(existsSync(path.join(b.root, ".git", "FETCH_HEAD"))).toBe(false);
  });

  it("works from a --depth 1 consumer clone, history included", async () => {
    const { bare, a, b } = twoMachines();
    await setOwner(a, PLAN);
    const late = () => T0 + 80 * HOUR;
    await setOwner({ ...b, now: late }, PLAN, { takeoverReason: "no heartbeat" });
    await appendOwnEvent({ ...b, now: () => T0 + 82 * HOUR }, PLAN, "heartbeat");
    const shallow = context(clone(bare, "--depth", "1"), {
      machineId: "cccccccc-0000-4000-8000-000000000003",
      sessionId: "sess-c",
      now: () => T0 + 200 * HOUR,
    });
    expect(await statusOf(shallow)).toMatchObject({
      state: "stale",
      record: { event: "heartbeat", sessionId: "sess-b" },
      lastTakeover: { from: { sessionId: "sess-a" }, reason: "no heartbeat" },
    });
    expect(await setOwner(shallow, PLAN, { takeoverReason: "aged out" })).toMatchObject({
      status: "written",
    });
    expect(eventsOf(bare)).toEqual(["set", "takeover", "heartbeat", "takeover"]);
  });

  it("release frees the plan without removing the ref, and only for the owner", async () => {
    const { bare, a, b } = twoMachines();
    await setOwner(a, PLAN);
    expect(await appendOwnEvent(b, PLAN, "release")).toMatchObject({ status: "held" });
    expect(await appendOwnEvent(a, PLAN, "release")).toMatchObject({ status: "written" });
    expect((await statusOf(b)).state).toBe("free");
    expect(await appendOwnEvent(a, PLAN, "release")).toMatchObject({ status: "unchanged" });
    expect(await setOwner(b, PLAN)).toMatchObject({ status: "written" });
    expect(eventsOf(bare)).toEqual(["set", "release", "set"]);
  });

  it("a repeated set by the owner keeps setAt and moves the heartbeat and to-do", async () => {
    const { a } = twoMachines();
    await setOwner(a, PLAN, { todo: "p1" });
    const again = await setOwner({ ...a, now: () => T0 + HOUR / 2 }, PLAN, { todo: "p2" });
    expect(again.view.record).toMatchObject({
      event: "set",
      todo: "p2",
      setAt: "2026-12-24T10:00:00.000Z",
      heartbeatAt: "2026-12-24T10:30:00.000Z",
    });
  });
});

describe("liveness and takeover", () => {
  it("a stale heartbeat needs an explicit takeover, which records from, reason and signals", async () => {
    const { bare, a, b } = twoMachines();
    a.config.machineLabel = "desk 1";
    await setOwner(a, PLAN, { todo: "p1" });
    const late = { ...b, now: () => T0 + 72 * HOUR };
    expect(await statusOf({ ...b, now: () => T0 + 72 * HOUR - 1 })).toMatchObject({
      state: "live",
    });
    expect(await setOwner(late, PLAN)).toMatchObject({
      status: "held",
      view: { state: "stale", record: { machineLabel: "desk 1" } },
    });
    expect(eventsOf(bare)).toEqual(["set"]);
    const taken = await setOwner(late, PLAN, { takeoverReason: "owner silent" });
    expect(taken.view.record).toMatchObject({
      event: "takeover",
      sessionId: "sess-b",
      machineId: MACHINE_B,
      reason: "owner silent",
      signals: ["heartbeat 3d old, threshold 72 h"],
      from: {
        sessionId: "sess-a",
        machineId: MACHINE_A,
        machineLabel: "desk 1",
        todo: "p1",
        heartbeatAt: "2026-12-24T10:00:00.000Z",
        ageSeconds: 72 * 3600,
      },
    });
  });

  it("the threshold comes from planOwner.staleAfterHours", async () => {
    const { a, b } = twoMachines();
    await setOwner(a, PLAN);
    const config = parseOwnerConfig({ planOwner: { staleAfterHours: 2 } });
    expect(await statusOf({ ...b, config, now: () => T0 + 3 * HOUR })).toMatchObject({
      state: "stale",
    });
  });

  it("another session of the same machine is judged by heartbeat age alone", async () => {
    const { a } = twoMachines();
    await setOwner(a, PLAN);
    const other = { ...a, sessionId: "sess-a2" };
    expect(await statusOf(other)).toMatchObject({
      state: "live",
      self: false,
      staleAt: "2026-12-27T10:00:00.000Z",
    });
    expect(await setOwner(other, PLAN, { takeoverReason: "looks gone" })).toMatchObject({
      status: "held",
      view: { state: "live" },
    });
    expect(await statusOf({ ...other, now: () => T0 + 72 * HOUR })).toMatchObject({
      state: "stale",
    });
  });

  it("refresh writes at most one heartbeat per hour and only for the owner", async () => {
    const { bare, a, b } = twoMachines();
    await setOwner(a, PLAN, { todo: "p1" });
    const at = (ms: number) => ({ ...a, now: () => T0 + ms });
    expect(await appendOwnEvent(at(HOUR - 1), PLAN, "heartbeat")).toMatchObject({
      status: "unchanged",
    });
    expect(await appendOwnEvent(at(HOUR), PLAN, "heartbeat")).toMatchObject({
      status: "written",
      view: { record: { event: "heartbeat", todo: "p1", setAt: "2026-12-24T10:00:00.000Z" } },
    });
    expect(await appendOwnEvent(b, PLAN, "heartbeat")).toMatchObject({ status: "held" });
    expect(eventsOf(bare)).toEqual(["set", "heartbeat"]);
  });
});

describe("rosterSession", () => {
  const row = (over: Partial<LiveRosterRow>): LiveRosterRow => ({
    kind: "interactive",
    role: "claude chat",
    pid: 10,
    parentPid: null,
    sessionId: "other",
    plan: null,
    todo: null,
    ageSeconds: 1,
    cwd: "/w",
    worktree: null,
    self: false,
    leaseHolder: false,
    ...over,
  });
  const roster = (rows: LiveRosterRow[], over: Partial<LiveRoster> = {}): LiveRoster => ({
    version: 1,
    root: "/w",
    generatedAt: "2026-12-24T10:00:00.000Z",
    lease: { kind: "free" },
    handoff: { plan: null, queueStatus: null },
    rows,
    worktrees: [],
    claims: [],
    transcripts: [],
    notes: [],
    ...over,
  });

  it("says not listed only when every live row is a known other session", () => {
    expect(rosterSession(roster([]), "s1")).toBe("not listed");
    expect(rosterSession(roster([row({})]), "s1")).toBe("not listed");
    expect(rosterSession(roster([row({ sessionId: "s1" })]), "s1")).toBe("listed");
    expect(rosterSession(roster([row({}), row({ sessionId: null })]), "s1")).toBe("unknown");
  });

  it("is unknown when the roster is partial", () => {
    for (const note of Object.values(LIVE_ROSTER_PARTIAL_NOTES)) {
      expect(rosterSession(roster([], { notes: [note] }), "s1")).toBe("unknown");
    }
  });

  it("treats a lease holder shown under the lease session as unknown", () => {
    const lease = { session: "lease-1" } as never;
    const held = roster([row({ sessionId: "lease-1", leaseHolder: true })], {
      lease: { kind: "held", lease, reason: "live" } as never,
    });
    expect(rosterSession(held, "s1")).toBe("unknown");
  });
});

describe("conflicts", () => {
  it("two machines that push from the same tip: the remote takes one, the loser records it", async () => {
    const { bare, a, b } = twoMachines();
    await setOwner(a, PLAN);
    const winner = tipOf(bare);
    git(bare, ["update-ref", "-d", REF]);
    moveRefDuringPush(b.root, bare, winner);
    const lost = await setOwner(b, PLAN);
    expect(lost).toMatchObject({
      status: "held",
      conflictRecorded: true,
      view: { record: { sessionId: "sess-a" } },
    });
    expect(eventsOf(bare)).toEqual(["set", "conflict"]);
    expect(await statusOf(b)).toMatchObject({
      state: "live",
      record: {
        event: "conflict",
        sessionId: "sess-a",
        machineId: MACHINE_A,
        conflict: { sessionId: "sess-b", machineId: MACHINE_B },
      },
    });
  });

  it("a real parallel set leaves exactly one owner", async () => {
    const { a, b } = twoMachines();
    const results = await Promise.all([setOwner(a, PLAN), setOwner(b, PLAN)]);
    expect(results.map((r) => r.status).sort()).toEqual(["held", "written"]);
    const winner = results[0]?.status === "written" ? "sess-a" : "sess-b";
    expect((await statusOf(a)).record?.sessionId).toBe(winner);
  });

  it("a takeover loses to the owner's own heartbeat", async () => {
    const { bare, a, b } = twoMachines();
    await setOwner(a, PLAN);
    const old = tipOf(bare);
    const late = () => T0 + 80 * HOUR;
    await appendOwnEvent({ ...a, now: late }, PLAN, "heartbeat");
    const heartbeat = tipOf(bare);
    git(bare, ["update-ref", REF, old]);
    moveRefDuringPush(b.root, bare, heartbeat);
    expect(await setOwner({ ...b, now: late }, PLAN, { takeoverReason: "silent" })).toMatchObject({
      status: "held",
      conflictRecorded: true,
      view: { state: "live", record: { sessionId: "sess-a" } },
    });
    expect(eventsOf(bare)).toEqual(["set", "heartbeat", "conflict"]);
  });

  it("the owner's heartbeat is re-parented over a conflict event", async () => {
    const { bare, a, b } = twoMachines();
    await setOwner(a, PLAN);
    const first = tipOf(bare);
    git(bare, ["update-ref", "-d", REF]);
    moveRefDuringPush(b.root, bare, first);
    await setOwner(b, PLAN);
    const conflict = tipOf(bare);
    git(bare, ["update-ref", REF, first]);
    moveRefDuringPush(a.root, bare, conflict);
    const late = { ...a, now: () => T0 + 2 * HOUR };
    expect(await appendOwnEvent(late, PLAN, "heartbeat")).toMatchObject({ status: "written" });
    expect(eventsOf(bare)).toEqual(["set", "conflict", "heartbeat"]);
    expect((await statusOf(b)).record?.conflict).toBeUndefined();
  });

  it("the owner's release stops when the new tip names another owner", async () => {
    const { bare, a, b } = twoMachines();
    await setOwner(a, PLAN);
    const first = tipOf(bare);
    await setOwner({ ...b, now: () => T0 + 80 * HOUR }, PLAN, { takeoverReason: "silent" });
    const taken = tipOf(bare);
    git(bare, ["update-ref", REF, first]);
    moveRefDuringPush(a.root, bare, taken);
    expect(await appendOwnEvent(a, PLAN, "release")).toMatchObject({
      status: "held",
      view: { record: { sessionId: "sess-b" } },
    });
    expect(tipOf(bare)).toBe(taken);
  });

  it("a set that meets a fresh release tries once more and does not revive the released owner", async () => {
    const { bare, a, b } = twoMachines();
    await setOwner(a, PLAN);
    const first = tipOf(bare);
    await appendOwnEvent(a, PLAN, "release");
    const released = tipOf(bare);
    git(bare, ["update-ref", REF, first]);
    moveRefDuringPush(b.root, bare, released);
    const late = { ...b, now: () => T0 + 80 * HOUR };
    expect(await setOwner(late, PLAN, { takeoverReason: "silent" })).toMatchObject({
      status: "written",
      view: { record: { event: "set", sessionId: "sess-b" } },
    });
    expect(eventsOf(bare)).toEqual(["set", "release", "set"]);
  });
});

describe("undecided and disabled", () => {
  it("an unreachable remote is undecided, never free", async () => {
    const { a } = twoMachines();
    git(a.root, ["remote", "set-url", "origin", "file:///nonexistent/ak-owner.git"]);
    await expect(readOwners(a, PLAN)).rejects.toBeInstanceOf(OwnerUndecidedError);
    await expect(setOwner(a, PLAN)).rejects.toBeInstanceOf(OwnerUndecidedError);
    const block = await collectOwnersBlock(a);
    expect(renderOwnersBlock(block)).toMatch(/^owners: unreadable \(.+\)$/);
  });

  it("a remote that refuses the write is undecided", async () => {
    const { bare, a } = twoMachines();
    const hook = path.join(bare, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'token abc123 refused' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const failure = await setOwner(a, PLAN).catch((err: Error) => err);
    expect(failure).toBeInstanceOf(OwnerUndecidedError);
    expect((failure as Error).message).not.toContain("abc123");
  });

  it("an unreadable, foreign or oversized tip is undecided", async () => {
    const { bare, a } = twoMachines();
    const other = JSON.stringify({
      plan: "another-plan",
      event: "set",
      sessionId: "s",
      machineId: MACHINE_A,
      setAt: "2026-12-24T10:00:00.000Z",
      heartbeatAt: "2026-12-24T10:00:00.000Z",
    });
    for (const body of ["not json", other, " ".repeat(17 * 1024)]) {
      plant(bare, body);
      expect(await statusOf(a)).toMatchObject({ state: "undecided", record: null });
      await expect(setOwner(a, PLAN)).rejects.toBeInstanceOf(OwnerUndecidedError);
    }
  });

  it("a hung remote ends at the time limit, transport child included", async () => {
    const { a } = twoMachines();
    git(a.root, ["remote", "set-url", "origin", "ssh://host.invalid/repo.git"]);
    const pidFile = path.join(a.root, ".git", "ssh.pid");
    const env = {
      ...ENV,
      GIT_SSH_VARIANT: "ssh",
      GIT_SSH_COMMAND: `echo $$ > '${pidFile}'; exec sleep 60 #`,
    };
    const started = Date.now();
    const block = await collectOwnersBlock({ ...a, env, deadline: Date.now() + 1_000 });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(block).toMatchObject({ status: "unreadable", reason: "reading the remote timed out" });
    const pid = Number(readFileSync(pidFile, "utf8"));
    await new Promise((r) => setTimeout(r, 200));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("no remote is disabled; a configured name that does not exist is undecided", async () => {
    const dir = makeTempDirSync("ak-owner-none-");
    git(dir, ["init", "-q"]);
    const alone = context(dir);
    expect(await ownerRemoteAvailable(alone)).toBe(false);
    expect(renderOwnersBlock(await collectOwnersBlock(alone))).toBe("owners: disabled (no remote)");
    const { a } = twoMachines();
    const config = parseOwnerConfig({ planOwner: { remote: "missing" } });
    await expect(ownerRemoteAvailable({ ...a, config })).rejects.toBeInstanceOf(
      OwnerUndecidedError,
    );
  });
});

describe("roster block", () => {
  it("lists live records of other machines only", async () => {
    const { bare, a, b } = twoMachines();
    a.config.machineLabel = "desk 1";
    await setOwner(a, PLAN, { todo: "p1" });
    await setOwner(b, "mine");
    await setOwner(a, "done");
    await appendOwnEvent(a, "done", "release");
    plant(bare, "not json", `${OWNER_REF_PREFIX}broken`);
    const block = await collectOwnersBlock({ ...b, now: () => T0 + 3 * HOUR });
    expect(block).toMatchObject({
      status: "ok",
      owners: [{ plan: PLAN, todo: "p1", machineLabel: "desk 1", heartbeatAgeSeconds: 10_800 }],
      undecided: ["broken"],
    });
    expect(renderOwnersBlock(block).split("\n")).toEqual([
      "owners (plans held by another machine):",
      `  ${PLAN}  to-do p1  desk 1  heartbeat 3h ago`,
      "  broken  unreadable record",
    ]);
    const aged = await collectOwnersBlock({ ...b, now: () => T0 + 80 * HOUR });
    expect(aged.owners).toEqual([]);
  });
});

describe("input checks", () => {
  it("plan names: one record per plan, git ref rules", async () => {
    const ctx = context(clone(makeRemote()));
    for (const input of [PLAN, `${PLAN}.plan.md`, `.cursor/plans/${PLAN}.plan.md`]) {
      expect(await parsePlanName(ctx, input)).toBe(PLAN);
    }
    for (const input of ["", "a b", "a..b", "x.lock", ".x", "a*", "a\u001b[31m", "x".repeat(201)]) {
      await expect(parsePlanName(ctx, input)).rejects.toBeInstanceOf(OwnerUsageError);
    }
  });

  it("ids, labels, reasons and config refuse what the record must not carry", () => {
    expect(parseOwnerId("demo:p1", "session id")).toBe("demo:p1");
    for (const id of ["a@b.c", "/home/x", "a b", "-x", ""]) {
      expect(() => parseOwnerId(id, "session id")).toThrow(OwnerUsageError);
    }
    expect(parseTakeoverReason(" silent\u001b[2J for 3 days, /run-plan-all takes it ")).toBe(
      "silent [2J for 3 days, /run-plan-all takes it",
    );
    for (const reason of [
      "",
      "ask me@example.invalid",
      "see /home/x/log",
      "in ~/x",
      "x".repeat(501),
    ]) {
      expect(() => parseTakeoverReason(reason)).toThrow(OwnerUsageError);
    }
    for (const planOwner of [
      { remote: "--upload-pack=x" },
      { remote: 1 },
      { staleAfterHours: 0 },
      { staleAfterHours: "24" },
      { machineLabel: "me@host" },
    ]) {
      expect(() => parseOwnerConfig({ planOwner })).toThrow(OwnerUsageError);
    }
    expect(() => parseOwnerConfig({ planOwner: true })).toThrow(OwnerUsageError);
    expect(parseOwnerConfig({ planOwner: {} }).enabled).toBe(true);
    expect(parseOwnerConfig({})).toEqual({
      enabled: false,
      remote: "origin",
      remoteConfigured: false,
      staleAfterHours: 72,
      machineLabel: null,
    });
  });

  it("a record from the remote keeps known fields only, free of control characters", () => {
    const base = {
      plan: PLAN,
      event: "takeover",
      sessionId: "s",
      machineId: MACHINE_A,
      setAt: "2026-12-24T10:00:00.000Z",
      heartbeatAt: "2026-12-24T10:00:00.000Z",
      reason: "a\u001b]0;x\u0007b\u202ec",
      signals: ["ok\u0000", 7],
      from: {
        sessionId: "t",
        machineId: MACHINE_B,
        heartbeatAt: "2026-12-20T10:00:00.000Z",
        ageSeconds: 5,
      },
      extra: "dropped",
    };
    const parsed = parseOwnerRecord(JSON.stringify(base), PLAN);
    expect(parsed).toMatchObject({ reason: "a ]0;x b c", signals: ["ok"] });
    expect(parsed).not.toHaveProperty("extra");
    for (const bad of [
      { sessionId: "a\u001b[31m" },
      { machineId: "host" },
      { machineLabel: "x\ny" },
      { event: "delete" },
      { heartbeatAt: "soon" },
      { from: null },
    ]) {
      expect(parseOwnerRecord(JSON.stringify({ ...base, ...bad }), PLAN)).toBeNull();
    }
  });
});

describe("machine id", () => {
  it("is one random UUID per machine, also for two first callers", async () => {
    const file = path.join(makeTempDirSync("ak-machine-"), "agent-kit", "machine.json");
    expect(await readMachineId(file)).toBeNull();
    const [one, two] = await Promise.all([ensureMachineId(file), ensureMachineId(file)]);
    expect(one).toBe(two);
    expect(await readMachineId(file)).toBe(one);
    writeFileSync(file, "{}");
    await expect(ensureMachineId(file)).rejects.toThrow(/no valid machine id/);
  });
});
