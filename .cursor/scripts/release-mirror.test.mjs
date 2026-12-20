import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BLUESKY_INTENT_BASE,
  blueskyIntentUrl,
  closedSection,
  graphemeLength,
  ledgerPath,
  NETWORKS,
  parseArgs,
  parseBlueskyPostUrl,
  parseXStatusUrl,
  releasePosts,
  validateThread,
  X_INTENT_BASE,
  xIntentUrl,
  xWeightedLength,
} from "./release-mirror.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const TEMPLATE = readFileSync(join(repoRoot, "docs/comms-templates/release.md"), "utf8");

/** The worked example of the release template: five thread posts, then the condensed post. */
function templateExample() {
  const example = TEMPLATE.slice(TEMPLATE.indexOf("## Example"));
  const blocks = [...example.matchAll(/```text\n([\s\S]*?)```/g)].map((m) => m[1].trimEnd());
  return {
    product: "Mission Kit",
    version: "6.22.1",
    install: "npx @dadado/agent-kit-cli@6.22.1 install",
    releaseUrl: "https://github.com/mission-kit/agent-kit/releases/tag/v6.22.1",
    site: "https://agent.missionkit.io",
    posts: blocks.slice(0, 5),
    condensed: blocks[5],
  };
}

function room(
  thread = templateExample(),
  changelog = "## [Unreleased]\n\n## [6.22.1] - d\n\n- x\n",
) {
  const dir = mkdtempSync(join(tmpdir(), "release-mirror-"));
  writeFileSync(join(dir, "CHANGELOG.md"), changelog);
  const threadPath = join(dir, "thread.json");
  writeFileSync(threadPath, JSON.stringify(thread));
  return { repoRoot: dir, threadPath, version: thread.version };
}

const xUrl = (n, handle = "missionKitAgent") => `https://x.com/${handle}/status/21296962032059${n}`;

test("X and Bluesky are active, Mastodon is gated, Hacker News is never a row", () => {
  assert.deepEqual(
    NETWORKS.map((n) => [n.key, n.shape, n.gate === null]),
    [
      ["x", "thread", true],
      ["bluesky", "condensed", true],
      ["mastodon", "condensed", false],
    ],
  );
});

test("the script holds no token, no HTTP client and no process spawn", () => {
  const source = readFileSync(join(here, "release-mirror.mjs"), "utf8");
  for (const banned of [
    "fetch(",
    "node:http",
    "node:https",
    "node:net",
    "child_process",
    "process.env",
  ])
    assert.ok(!source.includes(banned), `${banned} must not appear in release-mirror.mjs`);
});

test("closedSection never treats [Unreleased] as a release", () => {
  const log = "## [Unreleased]\n\n- a\n\n## [1.2.3] - d\n\n- b\n\n## [1.2.2] - d\n";
  assert.equal(closedSection(log, "Unreleased"), null);
  assert.match(closedSection(log, "1.2.3"), /- b/);
  assert.doesNotMatch(closedSection(log, "1.2.3"), /1\.2\.2/);
  assert.equal(closedSection(log, "1.2.4"), null);
});

test("X counts a link as 23, an arrow and an emoji as 2; Bluesky counts graphemes", () => {
  assert.equal(xWeightedLength("abc"), 3);
  assert.equal(xWeightedLength("→ a"), 4);
  assert.equal(xWeightedLength("a 👨‍👩‍👧 b"), 6);
  assert.equal(xWeightedLength("see https://example.com/a/very/long/path/that/goes/on/and/on"), 27);
  assert.equal(xWeightedLength("see missionkit.io now"), 31);
  assert.equal(xWeightedLength('Set roles.reviewer.scope to "tick"'), 34);
  assert.equal(graphemeLength("a 👨‍👩‍👧 b"), 5);
  assert.equal(graphemeLength("→ https://example.com"), 21);
});

test("the template example is a valid thread within both limits", () => {
  const thread = templateExample();
  assert.equal(thread.posts.length, 5);
  assert.deepEqual(validateThread(thread, "6.22.1"), []);
  for (const post of thread.posts) assert.ok(xWeightedLength(post) <= 280);
  assert.ok(graphemeLength(thread.condensed) <= 300);
});

test("validateThread names every reason a thread is not ready", () => {
  const base = templateExample();
  const errors = (patch, version = "6.22.1") =>
    validateThread({ ...base, ...patch }, version).join("\n");
  assert.match(errors({}, "6.22.2"), /thread version 6\.22\.1 is not the release 6\.22\.2/);
  assert.match(
    errors({ install: "npx @dadado/agent-kit-cli@6.22.10 install" }),
    /install does not pin/,
  );
  assert.match(errors({ releaseUrl: "http://example.com/v6.22.1" }), /not https/);
  assert.match(errors({ releaseUrl: "https://example.com/v6.22.1.5" }), /releaseUrl does not name/);
  assert.match(errors({ posts: [] }), /posts is missing or empty/);
  assert.match(
    errors({ posts: [...base.posts.slice(0, 4), "Mission Kit 6.22.1"] }),
    /install command/,
  );
  assert.match(
    errors({ posts: [...base.posts.slice(0, 4), "Mission Kit 6.22.1"] }),
    /release link/,
  );
  assert.match(
    errors({ posts: ["{{gain line}}", ...base.posts.slice(1)] }),
    /post 1 has an unresolved/,
  );
  assert.match(
    errors({ posts: [`${"→ ".repeat(100)}`, ...base.posts.slice(1)] }),
    /post 1 is 3\d\d weighted/,
  );
  assert.match(
    errors({ posts: ["a".repeat(301), ...base.posts.slice(1)] }),
    /post 1 is 301 graphemes/,
  );
  assert.match(errors({ condensed: undefined }), /condensed is missing/);
  assert.match(
    errors({ condensed: `${"a".repeat(300)} ${base.releaseUrl}` }),
    /condensed is \d+ graphemes/,
  );
  assert.match(
    errors({ condensed: "Mission Kit 6.22.1 is out." }),
    /condensed does not carry the release link/,
  );
});

test("a fixes-only release is one post, reused as the condensed post", () => {
  const base = templateExample();
  const post = `Fixed: a thing.\n\nMission Kit 6.22.1\n${base.install}\n${base.releaseUrl}`;
  const single = { ...base, posts: [post], condensed: undefined };
  assert.deepEqual(validateThread(single, "6.22.1"), []);
  const { lines } = releasePosts(room(single));
  assert.match(lines[0], /^release-post v6\.22\.1 x: post 1\/1 /);
  assert.ok(lines[1].endsWith(blueskyIntentUrl(post)));
});

test("compose links decode back to the exact text, line breaks and arrows included", () => {
  const text = 'Line one.\n\n→ agent\'s gain & "quote" (really!) + plus #tag 100% *';
  const x = new URL(xIntentUrl(text));
  assert.equal(`${x.origin}${x.pathname}`, X_INTENT_BASE);
  assert.equal(x.searchParams.get("text"), text);
  assert.ok(!x.search.includes("+"), "a space is %20, never +");
  assert.doesNotMatch(x.search, /[\s!'()*]/, "nothing a linkifier would stop at");
  assert.equal(x.searchParams.get("in_reply_to"), null);
  assert.equal(new URL(xIntentUrl(text, "123456")).searchParams.get("in_reply_to"), "123456");
  const b = new URL(blueskyIntentUrl(text));
  assert.equal(`${b.origin}${b.pathname}`, BLUESKY_INTENT_BASE);
  assert.equal(b.searchParams.get("text"), text);
  assert.deepEqual([...b.searchParams.keys()], ["text"]);
});

test("pasted post URLs are parsed strictly and stored without tracking parameters", () => {
  assert.deepEqual(
    parseXStatusUrl("https://x.com/missionKitAgent/status/2129696203205931246?s=20"),
    {
      handle: "missionKitAgent",
      id: "2129696203205931246",
      url: "https://x.com/missionKitAgent/status/2129696203205931246",
    },
  );
  assert.equal(parseXStatusUrl("https://twitter.com/a_b/status/2129696203205931246").handle, "a_b");
  assert.equal(parseXStatusUrl("https://x.com/missionKitAgent"), null);
  assert.equal(parseXStatusUrl("https://x.com/intent/tweet?text=a"), null);
  assert.equal(parseXStatusUrl("https://example.com/x.com/a/status/2129696203205931246"), null);
  assert.equal(
    parseBlueskyPostUrl("https://bsky.app/profile/missionkit.bsky.social/post/3n3zswdzn422z").rkey,
    "3n3zswdzn422z",
  );
  assert.equal(parseBlueskyPostUrl("https://bsky.app/profile/missionkit.bsky.social"), null);
});

test("refuses a version without a closed CHANGELOG section, and an invalid thread", () => {
  const r = room(templateExample(), "## [Unreleased]\n\n- x\n");
  assert.throws(() => releasePosts(r), /no closed section \[6\.22\.1\]/);
  const bad = room({ ...templateExample(), posts: ["only a hook"] });
  assert.throws(
    () => releasePosts(bad),
    /thread not ready:\n- the last post does not carry the install/,
  );
  assert.throws(() => releasePosts({ ...room(), posted: xUrl(1) }), /--posted needs --network/);
});

test("first run prints post 1 for X, the condensed post for Bluesky, and writes nothing", () => {
  const r = room();
  const thread = templateExample();
  const { lines, failed } = releasePosts(r);
  assert.equal(failed, 0);
  assert.equal(lines.length, 4);
  const x = xWeightedLength(thread.posts[0]);
  const bsky = graphemeLength(thread.condensed);
  assert.equal(
    lines[0],
    `release-post v6.22.1 x: post 1/5 (${x}/280) ${xIntentUrl(thread.posts[0])}`,
  );
  assert.equal(
    lines[1],
    `release-post v6.22.1 bluesky: post 1/1 (${bsky}/300) ${blueskyIntentUrl(thread.condensed)}`,
  );
  assert.match(lines[2], /^release-post v6\.22\.1 mastodon: gated: /);
  assert.match(lines[3], /^release-post v6\.22\.1 discord: /);
  assert.ok(!existsSync(ledgerPath(r.repoRoot, "Mission Kit", "6.22.1")));
});

test("each pasted X URL records the post and the next link replies to it, in a line", () => {
  const r = room();
  const thread = templateExample();
  for (let n = 1; n <= 4; n += 1) {
    const { lines, failed } = releasePosts({ ...r, only: "x", posted: `${xUrl(n)}?s=20` });
    assert.equal(failed, 0);
    assert.equal(lines.length, 1);
    const link = new URL(lines[0].split(" ").at(-1));
    assert.match(lines[0], new RegExp(`x: post ${n + 1}/5 `));
    assert.equal(link.searchParams.get("text"), thread.posts[n]);
    assert.equal(link.searchParams.get("in_reply_to"), `21296962032059${n}`);
  }
  // A re-run without --posted prints the same next link; a repeated paste is a no-op.
  const again = releasePosts({ ...r, only: "x" });
  assert.match(again.lines[0], /x: post 5\/5 /);
  assert.match(releasePosts({ ...r, only: "x", posted: xUrl(4) }).lines[0], /x: post 5\/5 /);
  const done = releasePosts({ ...r, only: "x", posted: xUrl(5) });
  assert.equal(done.lines[0], `release-post v6.22.1 x: posted 5/5 ${xUrl(1)}`);
  const extra = releasePosts({ ...r, only: "x", posted: xUrl(6) });
  assert.equal(extra.failed, 1);
  assert.match(extra.lines[0], /failed: already complete \(5\/5\)/);
  const ledger = JSON.parse(readFileSync(ledgerPath(r.repoRoot, "Mission Kit", "6.22.1"), "utf8"));
  assert.equal(ledger.networks.x.status, "posted");
  assert.deepEqual(
    ledger.networks.x.posts,
    [1, 2, 3, 4, 5].map((n) => xUrl(n)),
  );
});

test("a post from another account, or a URL that is not a post, is refused and not recorded", () => {
  const r = room();
  const wrong = releasePosts({ ...r, only: "x", posted: xUrl(1, "someone") });
  assert.equal(wrong.failed, 1);
  assert.match(wrong.lines[0], /failed: posted from someone, expected missionKitAgent/);
  const junk = releasePosts({ ...r, only: "x", posted: "https://x.com/home" });
  assert.match(junk.lines[0], /failed: not a x post URL/);
  assert.ok(!existsSync(ledgerPath(r.repoRoot, "Mission Kit", "6.22.1")));
  const allowed = releasePosts({ ...r, only: "x", posted: xUrl(1, "someone"), account: "someone" });
  assert.equal(allowed.failed, 0);
  assert.match(allowed.lines[0], /x: post 2\/5 /);
  const gated = releasePosts({ ...r, only: "mastodon", posted: "https://example.social/@a/1" });
  assert.equal(gated.failed, 1);
});

test("Bluesky records its one post; skip marks what was not posted", () => {
  const r = room();
  const url = "https://bsky.app/profile/missionkit.bsky.social/post/3n3zswdzn422z";
  const posted = releasePosts({ ...r, only: "bluesky", posted: url });
  assert.equal(posted.lines[0], `release-post v6.22.1 bluesky: posted 1/1 ${url}`);
  releasePosts({ ...r, only: "x", posted: xUrl(1) });
  const skipped = releasePosts({ ...r, skip: true });
  assert.equal(skipped.failed, 0);
  assert.match(
    skipped.lines[0],
    /x: skipped \(follow-up line in HANDOFF\); to resume: post 2\/5 .*in_reply_to=212969620320591$/,
  );
  assert.match(skipped.lines[1], /bluesky: posted 1\/1 /);
  // The operator can still finish a skipped thread later.
  assert.match(releasePosts({ ...r, only: "x", posted: xUrl(2) }).lines[0], /x: post 3\/5 /);
});

test("another product passes its own changelog", () => {
  const thread = {
    ...templateExample(),
    product: "Desktop App",
    install: "Download 6.22.1 from the release page",
  };
  thread.posts = [
    ...thread.posts.slice(0, 4),
    `${thread.install}\n${thread.releaseUrl}\n${thread.site}`,
  ];
  const r = room(thread, "## [Unreleased]\n");
  const other = join(r.repoRoot, "OTHER.md");
  writeFileSync(other, "## [6.22.1] - d\n\n- x\n");
  assert.throws(() => releasePosts(r), /no closed section/);
  const { lines } = releasePosts({ ...r, changelogPath: other, only: "x", posted: xUrl(1) });
  assert.match(lines[0], /x: post 2\/5 /);
  assert.ok(existsSync(ledgerPath(r.repoRoot, "Desktop App", "6.22.1")));
  assert.match(ledgerPath(r.repoRoot, "Desktop App", "6.22.1"), /desktop-app-v6\.22\.1\.json$/);
});

test("a connector post is recorded as scheduled, then complete with one URL", () => {
  const r = room();
  const sched = releasePosts({ ...r, only: "x", via: "typefully", scheduled: "9123456" });
  assert.equal(sched.failed, 0);
  assert.equal(
    sched.lines[0],
    "release-post v6.22.1 x: scheduled via typefully draft 9123456; record the public URL with --via typefully --posted <url>",
  );
  assert.match(releasePosts({ ...r, only: "x" }).lines[0], /scheduled via typefully draft 9123456/);
  const done = releasePosts({ ...r, only: "x", via: "typefully", posted: xUrl(1) });
  assert.equal(done.failed, 0);
  assert.equal(done.lines[0], `release-post v6.22.1 x: posted via typefully ${xUrl(1)}`);
  const ledger = JSON.parse(readFileSync(ledgerPath(r.repoRoot, "Mission Kit", "6.22.1"), "utf8"));
  assert.equal(ledger.networks.x.status, "posted");
  assert.equal(ledger.networks.x.via, "typefully");
  assert.deepEqual(ledger.networks.x.posts, [xUrl(1)]);
  const again = releasePosts({ ...r, only: "x", via: "typefully", scheduled: "1" });
  assert.equal(again.failed, 1);
  assert.match(again.lines[0], /already posted/);
});

test("connector flags are refused when incomplete or unknown", () => {
  const r = room();
  assert.throws(
    () => releasePosts({ ...r, only: "x", via: "buffer", scheduled: "1" }),
    /unknown connector/,
  );
  assert.throws(
    () => releasePosts({ ...r, via: "typefully", scheduled: "1" }),
    /--scheduled needs/,
  );
  assert.throws(() => releasePosts({ ...r, only: "x", via: "typefully" }), /--via needs/);
  assert.throws(
    () => releasePosts({ ...r, only: "x", via: "typefully", scheduled: "1", skip: true }),
    /does not go with/,
  );
});

test("parseArgs", () => {
  assert.deepEqual(
    parseArgs([
      "--version=1.2.3",
      "--thread",
      "t.json",
      "--network",
      "x",
      "--posted",
      "u",
      "--skip",
    ]),
    {
      version: "1.2.3",
      thread: "t.json",
      changelog: null,
      network: "x",
      posted: "u",
      skip: true,
      account: null,
      via: null,
      scheduled: null,
      help: false,
    },
  );
});
