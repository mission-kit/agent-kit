import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  brasiliaDay,
  brasiliaInstant,
  busyDays,
  CADENCE_ORDER,
  daySlots,
  easterSunday,
  groupByQuota,
  isBusinessDay,
  linksOf,
  placeDrafts,
  planCadence,
  readLedgers,
  remoteHolds,
  reviewCadence,
  slotMinute,
  waitingDrafts,
} from "./release-cadence.mjs";
import { NETWORKS, releasePosts } from "./release-mirror.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ALL = "x,linkedin,bluesky,substack,threads";
const SITE = "https://agent.example.io";
const notes = (v) => `https://github.com/mission-kit/agent-kit/releases/tag/v${v}`;

function threadOf(version, patch = {}) {
  const install = `npx missionkit@${version} install`;
  return {
    product: "Mission Kit",
    version,
    install,
    releaseUrl: notes(version),
    site: SITE,
    posts: [
      `Mission Kit v${version}: a gain.\n\n→ one`,
      `Mission Kit ${version}\n\n${install}\n\nNotes: ${notes(version)}\nSite: ${SITE}`,
    ],
    condensed: `Mission Kit v${version}: a gain.\n\nNotes: ${notes(version)}`,
    ptBr: {
      post: `Mission Kit v${version}: um ganho.\n\nNotas: ${notes(version)}`,
      condensed: `Mission Kit v${version}: um ganho.\n\nNotas: ${notes(version)}`,
    },
    ...patch,
  };
}

const rooms = [];
after(() => {
  for (const dir of rooms) rmSync(dir, { recursive: true, force: true });
});

const LOG = ["6.40.0", "6.39.1", "6.39.0", "6.38.1"]
  .map((v) => `## [${v}] - d\n\n- x\n`)
  .join("\n");

function room(version = "6.40.0", patch = {}, changelog = `## [Unreleased]\n\n${LOG}`) {
  const dir = mkdtempSync(join(tmpdir(), "release-cadence-"));
  rooms.push(dir);
  writeFileSync(join(dir, "CHANGELOG.md"), changelog);
  const threadPath = join(dir, "thread.json");
  writeFileSync(threadPath, JSON.stringify(threadOf(version, patch)));
  return { repoRoot: dir, threadPath, version };
}

/** A public web where everything is live, with per-URL overrides. */
function web(version, overrides = {}) {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    const o = overrides[url];
    if (o instanceof Error) throw o;
    const body = url.startsWith("https://registry.npmjs.org/")
      ? JSON.stringify({ version })
      : `<b>v${version}</b>`;
    return { status: o?.status ?? 200, text: async () => o?.body ?? body };
  };
  return { fetchImpl, seen };
}

// Friday 2027-01-08 14:00 Brasília.
const FRIDAY = new Date("2027-01-08T17:00:00Z");
const plan = (r, extra = {}) =>
  planCadence({
    ...r,
    connected: ALL,
    quota: 10,
    now: FRIDAY,
    fetchImpl: web(r.version).fetchImpl,
    ...extra,
  });
const clock = (d) => new Date(d.getTime() - 3 * 3_600_000).toISOString().slice(0, 16);

test("one draft per network, one per hour from 09:00 on the next business day, English from 10:00", async () => {
  const { code, drafts, lines } = await plan(room());
  assert.equal(code, 0);
  assert.deepEqual(
    drafts.map((d) => d.keys),
    CADENCE_ORDER.map((k) => [k]),
  );
  drafts.forEach((d, i) => {
    assert.equal(clock(d.slot).slice(0, 13), `2027-01-11T${String(9 + i).padStart(2, "0")}`);
    const lang = NETWORKS.find((n) => n.key === d.keys[0]).lang;
    if (lang === "en") assert.ok(Number(clock(d.slot).slice(11, 13)) >= 10);
  });
  assert.equal(new Set(drafts.map((d) => clock(d.slot).slice(14))).size > 1, true);
  assert.match(
    lines.join("\n"),
    /--network linkedin --via typefully --scheduled <draft id> --slot 2027-01-11T12:/,
  );
});

test("minutes are stable for a release and stay between 3 and 22", () => {
  for (const key of CADENCE_ORDER)
    for (const v of ["6.40.0", "7.0.0", "7.1.0"]) {
      const m = slotMinute("Mission Kit", v, key);
      assert.equal(m, slotMinute("Mission Kit", v, key));
      assert.ok(m >= 3 && m <= 22);
    }
});

test("without a pt-BR network the day opens at 10:00", () => {
  const rows = NETWORKS.filter((n) => ["x", "bluesky"].includes(n.key));
  assert.deepEqual(
    daySlots("Mission Kit", "6.40.0", rows).map((s) => [s.key, s.hour]),
    [
      ["bluesky", 10],
      ["x", 11],
    ],
  );
});

test("the same day is used only while the first send is 15 minutes away", () => {
  const drafts = [{ keys: ["linkedin"], hour: 9, minute: 10 }];
  const day = (now) => brasiliaDay(placeDrafts(drafts, new Date(now))[0].slot);
  assert.equal(day("2027-01-11T11:55:00Z"), "2027-01-11");
  assert.equal(day("2027-01-11T11:56:00Z"), "2027-01-12");
});

test("weekends and national holidays are not business days", () => {
  assert.equal(easterSunday(2027), "2027-03-28");
  assert.equal(easterSunday(2026), "2026-04-05");
  for (const d of ["2026-12-25", "2026-12-26", "2026-12-27", "2027-01-01", "2027-03-26"])
    assert.equal(isBusinessDay(d), false, d);
  for (const d of ["2026-12-28", "2026-12-31", "2027-01-04"])
    assert.equal(isBusinessDay(d), true, d);
  // Released on Thursday 2026-12-31 in the afternoon: Friday is a holiday, so Monday.
  const [placed] = placeDrafts(
    [{ keys: ["x"], hour: 10, minute: 5 }],
    new Date("2026-12-31T18:00:00Z"),
  );
  assert.equal(brasiliaDay(placed.slot), "2027-01-04");
});

test("with less quota than networks the last draft carries the networks left", () => {
  const slots = daySlots(
    "Mission Kit",
    "6.40.0",
    NETWORKS.filter((n) => !n.gate),
  );
  const shape = (q) => groupByQuota(slots, q).map((d) => [d.hour, d.keys.join(",")]);
  assert.equal(shape(5).length, 5);
  assert.deepEqual(shape(3), [
    [9, "linkedin"],
    [10, "bluesky"],
    [11, "x,threads,substack"],
  ]);
  assert.deepEqual(shape(2), [
    [9, "linkedin"],
    [10, "bluesky,x,threads,substack"],
  ]);
  // One draft holds English texts too, so it waits for 10:00.
  assert.deepEqual(shape(1), [[10, "linkedin,bluesky,x,threads,substack"]]);
  assert.deepEqual(shape(0), []);
});

test("drafts already waiting hold quota, and no quota is exit 2 with the networks left", async () => {
  const r = room();
  releasePosts({
    ...r,
    only: "linkedin",
    via: "typefully",
    scheduled: "1",
    slot: "2027-01-11T12:05:00Z",
  });
  assert.equal(waitingDrafts(readLedgers(r.repoRoot)), 1);
  const { drafts } = await plan(r, { quota: 3 });
  assert.deepEqual(
    drafts.map((d) => d.keys.join(",")),
    ["bluesky", "x,threads,substack"],
  );
  const out = await plan(r, { quota: 1 });
  assert.equal(out.code, 2);
  assert.match(
    out.lines.at(-1),
    /no quota \(1 left, 1 drafts waiting\).*bluesky, x, threads, substack/,
  );
});

test("a re-run plans only what the ledger does not have, at the same hours", async () => {
  const r = room();
  const first = await plan(r);
  for (const d of first.drafts.slice(0, 2))
    releasePosts({
      ...r,
      only: d.keys[0],
      via: "typefully",
      scheduled: "9",
      slot: d.slot.toISOString(),
    });
  const again = await plan(r);
  assert.deepEqual(
    again.drafts.map((d) => [d.keys[0], d.slot.toISOString()]),
    first.drafts.slice(2).map((d) => [d.keys[0], d.slot.toISOString()]),
  );
  for (const d of again.drafts)
    releasePosts({
      ...r,
      only: d.keys[0],
      via: "typefully",
      scheduled: "9",
      slot: d.slot.toISOString(),
    });
  const { fetchImpl, seen } = web(r.version);
  const done = await plan(r, { fetchImpl });
  assert.deepEqual(
    [done.code, done.lines, seen],
    [0, ["release-post v6.40.0: nothing to schedule"], []],
  );
});

test("another release never shares the day", async () => {
  const r = room();
  const other = { product: "Colony", version: "0.8.0" };
  const log = join(r.repoRoot, "OTHER.md");
  writeFileSync(log, "## [0.8.0] - d\n\n- x\n");
  const base = threadOf("0.8.0");
  const swap = (t) => t.replaceAll("Mission Kit", "Colony");
  const threadPath = join(r.repoRoot, "other.json");
  writeFileSync(
    threadPath,
    JSON.stringify({
      ...base,
      product: "Colony",
      posts: base.posts.map(swap),
      condensed: swap(base.condensed),
      ptBr: { post: swap(base.ptBr.post), condensed: swap(base.ptBr.condensed) },
    }),
  );
  releasePosts({
    repoRoot: r.repoRoot,
    version: "0.8.0",
    threadPath,
    changelogPath: log,
    only: "x",
    via: "typefully",
    scheduled: "5",
    slot: "2027-01-11T14:05:00Z",
  });
  assert.deepEqual([...busyDays(readLedgers(r.repoRoot), "Mission Kit", "6.40.0")], ["2027-01-11"]);
  assert.deepEqual([...busyDays(readLedgers(r.repoRoot), other.product, other.version)], []);
  const { drafts } = await plan(r);
  assert.equal(brasiliaDay(drafts[0].slot), "2027-01-12");
});

test("every failed check holds the whole release and prints one HANDOFF line", async () => {
  const npm = "https://registry.npmjs.org/missionkit/6.40.0";
  const cases = [
    [{ [npm]: { status: 404 } }, /npm has no missionkit@6\.40\.0 \(HTTP 404\)/],
    [{ [npm]: { body: '{"version":"6.40.0","deprecated":"bad"}' } }, /deprecated on npm/],
    [{ [SITE]: { body: "v6.39.1" } }, /agent\.example\.io does not show 6\.40\.0/],
    [{ [notes("6.40.0")]: { status: 404 } }, /tag\/v6\.40\.0 answers HTTP 404/],
    [{ [SITE]: new Error("offline") }, /agent\.example\.io answers Error/],
  ];
  for (const [overrides, reason] of cases) {
    const { code, drafts, lines } = await plan(room(), {
      fetchImpl: web("6.40.0", overrides).fetchImpl,
    });
    assert.equal(code, 1);
    assert.deepEqual(drafts, []);
    assert.match(lines[0], reason);
    assert.equal(lines.filter((l) => l.startsWith("HANDOFF: ")).length, 1);
  }
});

test("an open CHANGELOG section or a text over a limit holds, with no request made", async () => {
  const { fetchImpl, seen } = web("6.40.0");
  const open = await plan(room("6.41.0"), { fetchImpl });
  assert.equal(open.code, 1);
  assert.match(open.lines[0], /held: .*no closed section \[6\.41\.0\]/);
  const long = threadOf("6.40.0").condensed + "a".repeat(300);
  const over = await plan(room("6.40.0", { condensed: long }), { fetchImpl });
  assert.match(over.lines[0], /held: thread not ready: condensed is \d+ graphemes/);
  assert.match(
    (await plan(room("6.40.0", { ptBr: undefined }), { fetchImpl })).lines[0],
    /linkedin has no pt-BR text/,
  );
  assert.deepEqual(seen, []);
});

test("a patch waits for the next minor unless it covers a minor that was never posted", async () => {
  assert.match((await plan(room("6.39.1"))).lines[0], /a patch gets no post of its own/);
  assert.equal((await plan(room("6.39.1", { covers: ["6.39.0"] }))).code, 0);
  assert.match(
    (await plan(room("6.39.1", { covers: ["6.38.1"] }))).lines[0],
    /a patch gets no post/,
  );
  assert.match(
    (await plan(room("6.39.1", { covers: ["6.41.0"] }))).lines[0],
    /has no closed section/,
  );
  assert.match((await plan(room("6.39.1", { covers: ["6.40.0"] }))).lines[0], /is not older/);
  const r = room("6.39.1", { covers: ["6.39.0"] });
  const minor = join(r.repoRoot, "minor.json");
  writeFileSync(minor, JSON.stringify(threadOf("6.39.0")));
  releasePosts({
    ...r,
    version: "6.39.0",
    threadPath: minor,
    only: "x",
    via: "typefully",
    scheduled: "3",
  });
  assert.match((await plan(r)).lines[0], /covers 6\.39\.0, whose own post already went out/);
});

test("an older release is held once a newer one was scheduled", async () => {
  const r = room("6.40.0");
  releasePosts({ ...r, only: "x", via: "typefully", scheduled: "3" });
  const old = join(r.repoRoot, "old.json");
  writeFileSync(old, JSON.stringify(threadOf("6.39.0")));
  const { lines } = await plan({ ...r, version: "6.39.0", threadPath: old });
  assert.match(lines[0], /a post of 6\.40\.0 already went out or is scheduled/);
});

test("Colony starts at 0.8.0, and a linked worktree is refused", async () => {
  const base = threadOf("0.7.0");
  const swap = (t) => t.replaceAll("Mission Kit", "Colony IDE");
  const r = room(
    "0.7.0",
    {
      product: "Colony IDE",
      posts: base.posts.map(swap),
      condensed: swap(base.condensed),
      ptBr: { post: swap(base.ptBr.post), condensed: swap(base.ptBr.condensed) },
    },
    "## [0.7.0] - d\n",
  );
  assert.match((await plan(r)).lines[0], /Colony IDE gets release posts from 0\.8\.0 on/);
  const linked = room();
  writeFileSync(join(linked.repoRoot, ".git"), "gitdir: /elsewhere\n");
  assert.match((await plan(linked)).lines[0], /linked worktree/);
});

test("a network without a standing authorization is left out and named", async () => {
  const networks = NETWORKS.map((n) => (n.key === "threads" ? { ...n, connectorAuth: null } : n));
  const { drafts, lines } = await plan(room(), { networks });
  assert.match(lines[0], /threads: left out, no standing authorization/);
  assert.ok(!drafts.some((d) => d.keys.includes("threads")));
});

test("a replaced version: what is still waiting is cancelled, what went out is recorded", async () => {
  const r = room("6.39.0");
  releasePosts({
    ...r,
    only: "linkedin",
    via: "typefully",
    scheduled: "1",
    slot: "2027-01-08T12:05:00Z",
  });
  releasePosts({
    ...r,
    only: "x,substack",
    via: "typefully",
    scheduled: "2",
    slot: "2027-01-08T20:05:00Z",
  });
  releasePosts({ ...r, only: "threads", via: "typefully", scheduled: "3" });
  const { code, lines } = await reviewCadence({ repoRoot: r.repoRoot, now: FRIDAY });
  assert.equal(code, 1);
  assert.match(
    lines[0],
    /linkedin: typefully draft 1 .*read it, then record --posted or --draft-error/,
  );
  assert.match(
    lines[1],
    /x,substack: typefully draft 2 .*delete it, then record --network x,substack --via typefully --cancelled "replaced by 6\.40\.0"/,
  );
  assert.match(lines[2], /threads: typefully draft 3 \(time not recorded\): read it first/);
  const done = releasePosts({
    ...r,
    only: "x,substack",
    via: "typefully",
    cancelled: "replaced by 6.40.0",
  });
  assert.equal(done.failed, 0);
  assert.match(
    done.lines[0],
    /x: cancelled \(typefully draft 2: replaced by 6\.40\.0\); the next release post covers it/,
  );
  assert.deepEqual(done.next, []);
  // Cancelled is final for the version: no new draft, no compose page, no second cancel.
  assert.equal(releasePosts({ ...r, only: "x", via: "typefully", scheduled: "7" }).failed, 1);
  assert.equal(releasePosts({ ...r, only: "x", via: "typefully", cancelled: "again" }).failed, 1);
  assert.ok(!releasePosts(r).next.some((n) => ["x", "substack"].includes(n.key)));
  const later = await reviewCadence({ repoRoot: r.repoRoot, now: FRIDAY });
  assert.ok(!later.lines.some((l) => l.includes("draft 2")));
});

test("a withdrawn release is cancelled too; a live one just waits", async () => {
  const r = room("6.40.0");
  releasePosts({ ...r, only: "x", via: "typefully", scheduled: "1", slot: "2027-01-11T14:05:00Z" });
  const review = (overrides) =>
    reviewCadence({ ...r, now: FRIDAY, fetchImpl: web("6.40.0", overrides).fetchImpl });
  const live = await review({});
  assert.deepEqual([live.code, live.lines.length], [0, 1]);
  assert.match(live.lines[0], /: waiting$/);
  const gone = await review({ [notes("6.40.0")]: { status: 404 } });
  assert.equal(gone.code, 1);
  assert.match(gone.lines[0], /--cancelled "https:\/\/github\.com\/.*answers HTTP 404"/);
});

test("slot and cancel flags are refused when incomplete", () => {
  const r = room();
  assert.throws(() => releasePosts({ ...r, slot: "2027-01-11T12:00:00Z" }), /--slot goes with/);
  assert.throws(
    () => releasePosts({ ...r, only: "x", via: "typefully", scheduled: "1", slot: "monday" }),
    /--slot is not a date/,
  );
  assert.throws(
    () => releasePosts({ ...r, cancelled: "x", via: "typefully" }),
    /--cancelled needs/,
  );
});

test("links are read without the punctuation around them", () => {
  const t = threadOf("6.40.0", {
    condensed: "See (https://a.example/x), then https://b.example/y.",
  });
  assert.ok(linksOf(t).includes("https://a.example/x"));
  assert.ok(linksOf(t).includes("https://b.example/y"));
});

test("a product without an npx line has no npm check", async () => {
  const { fetchImpl, seen } = web("0.8.0");
  const thread = { ...threadOf("0.8.0"), install: "Download 0.8.0 from the release page" };
  assert.deepEqual(await remoteHolds({ thread, version: "0.8.0", fetchImpl }), []);
  assert.ok(!seen.some((u) => u.includes("npmjs")));
});

test("the script holds no token and has no way to publish", () => {
  const source = readFileSync(join(here, "release-cadence.mjs"), "utf8");
  for (const banned of [
    "publish_at",
    "api.typefully.com",
    "process.env",
    "child_process",
    "method:",
    "writeFile",
    "Authorization:",
  ])
    assert.ok(!source.includes(banned), `${banned} must not appear in release-cadence.mjs`);
  assert.equal(brasiliaInstant("2026-12-28", 9, 7).toISOString(), "2026-12-28T12:07:00.000Z");
});
