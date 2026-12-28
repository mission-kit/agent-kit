import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BLUESKY_INTENT_BASE,
  blueskyIntentUrl,
  closedSection,
  graphemeLength,
  LINKEDIN_PAGE_URL,
  ledgerPath,
  main,
  NETWORKS,
  parseArgs,
  parseBlueskyPostUrl,
  parseLinkedinPostUrl,
  parseSubstackNoteUrl,
  parseThreadsPostUrl,
  parseXStatusUrl,
  releasePosts,
  SUBSTACK_NOTES_URL,
  THREADS_INTENT_BASE,
  threadsIntentUrl,
  validateThread,
  X_INTENT_BASE,
  xIntentUrl,
  xWeightedLength,
} from "./release-mirror.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const TEMPLATE = readFileSync(join(repoRoot, "docs/comms-templates/release.md"), "utf8");

/**
 * The worked example of the release template: five thread posts, the condensed post, then the
 * pt-BR post (LinkedIn) and the pt-BR condensed post (Threads).
 */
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
    ptBr: { post: blocks[6], condensed: blocks[7] },
  };
}

/** Dirs made by room(), removed when the file ends. */
const rooms = [];
after(() => {
  for (const dir of rooms) rmSync(dir, { recursive: true, force: true });
});

function room(
  thread = templateExample(),
  changelog = "## [Unreleased]\n\n## [6.22.1] - d\n\n- x\n",
) {
  const dir = mkdtempSync(join(tmpdir(), "release-mirror-"));
  rooms.push(dir);
  writeFileSync(join(dir, "CHANGELOG.md"), changelog);
  const threadPath = join(dir, "thread.json");
  writeFileSync(threadPath, JSON.stringify(thread));
  return { repoRoot: dir, threadPath, version: thread.version };
}

const xUrl = (n, handle = "missionKitAgent") => `https://x.com/${handle}/status/21296962032059${n}`;

test("every Typefully network is a row, Mastodon is gated, Hacker News is never a row", () => {
  assert.deepEqual(
    NETWORKS.map((n) => [n.key, n.shape, n.lang, n.compose, n.gate === null]),
    [
      ["x", "thread", "en", "intent", true],
      ["bluesky", "condensed", "en", "intent", true],
      ["linkedin", "long", "pt-BR", "clipboard", true],
      ["substack", "condensed", "en", "clipboard", true],
      ["threads", "condensed", "pt-BR", "intent", true],
      ["mastodon", "condensed", "en", "clipboard", false],
    ],
  );
});

test("every live network has a standing connector authorization; gated Mastodon has none", () => {
  assert.deepEqual(
    NETWORKS.filter((n) => n.connectorAuth).map((n) => n.key),
    ["x", "bluesky", "linkedin", "substack", "threads"],
  );
});

test("the scripts never schedule or publish: no publish_at, no Typefully API host", () => {
  for (const file of ["release-mirror.mjs", "release-compose-open.mjs"]) {
    const source = readFileSync(join(here, file), "utf8");
    for (const banned of ["publish_at", "api.typefully.com", "confirm_publish"])
      assert.ok(!source.includes(banned), `${banned} must not appear in ${file}`);
  }
});

test("the script holds no token, no HTTP client and no process spawn (the opener is apart)", () => {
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
  assert.ok([...thread.ptBr.post].length <= 3000);
  assert.ok([...thread.ptBr.condensed].length <= 500);
  for (const text of [thread.posts[0], thread.condensed, thread.ptBr.post, thread.ptBr.condensed])
    assert.ok(text.startsWith("Mission Kit v6.22.1:"), text.slice(0, 40));
});

test("post 1, the condensed post and the pt-BR texts open with the product and the version", () => {
  const base = templateExample();
  const errors = (patch) => validateThread({ ...base, ...patch }, "6.22.1").join("\n");
  const unversioned = base.posts[0].replace("Mission Kit v6.22.1: a", "A");
  assert.match(
    errors({ posts: [unversioned, ...base.posts.slice(1)] }),
    /post 1 does not open with "Mission Kit v6\.22\.1"/,
  );
  assert.match(
    errors({ condensed: base.condensed.replace("Mission Kit v6.22.1: ", "") }),
    /condensed does not open with/,
  );
  assert.match(
    errors({ ptBr: { ...base.ptBr, post: base.ptBr.post.replace("Mission Kit v6.22.1: ", "") } }),
    /ptBr\.post does not open with/,
  );
  assert.match(errors({ ptBr: { post: base.ptBr.post } }), /ptBr\.condensed is missing/);
  assert.match(
    errors({ ptBr: { ...base.ptBr, condensed: `${base.ptBr.condensed} ${"a".repeat(500)}` } }),
    /ptBr\.condensed is \d+ characters \(Threads limit 500\)/,
  );
  assert.match(
    errors({ ptBr: { ...base.ptBr, post: `${base.ptBr.post} ${"a".repeat(3000)}` } }),
    /ptBr\.post is \d+ characters \(LinkedIn limit 3000\)/,
  );
  assert.match(
    errors({ ptBr: { ...base.ptBr, post: "Mission Kit v6.22.1: sem link" } }),
    /ptBr\.post does not carry the release link/,
  );
  assert.match(errors({ ptBr: "texto" }), /ptBr is not an object/);
  assert.deepEqual(validateThread({ ...base, ptBr: undefined }, "6.22.1"), []);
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
  const post = `Mission Kit v6.22.1: fixed a thing.\n\n${base.install}\n${base.releaseUrl}`;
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
  const bad = room({ ...templateExample(), posts: ["Mission Kit v6.22.1: only a hook"] });
  assert.throws(
    () => releasePosts(bad),
    /thread not ready:\n- the last post does not carry the install/,
  );
  assert.throws(() => releasePosts({ ...room(), posted: xUrl(1) }), /--posted needs --network/);
});

test("first run prints one line per network in order, and writes nothing", () => {
  const r = room();
  const thread = templateExample();
  const { lines, failed, next } = releasePosts(r);
  assert.equal(failed, 0);
  assert.equal(lines.length, 7);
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
  assert.equal(
    lines[2],
    `release-post v6.22.1 linkedin: post 1/1 (${[...thread.ptBr.post].length}/3000) copy the text, then open ${LINKEDIN_PAGE_URL}`,
  );
  assert.equal(
    lines[3],
    `release-post v6.22.1 substack: post 1/1 (${[...thread.condensed].length}/300) copy the text, then open ${SUBSTACK_NOTES_URL}`,
  );
  assert.equal(
    lines[4],
    `release-post v6.22.1 threads: post 1/1 (${[...thread.ptBr.condensed].length}/500) ${threadsIntentUrl(thread.ptBr.condensed)}`,
  );
  assert.match(lines[5], /^release-post v6\.22\.1 mastodon: gated: /);
  assert.match(lines[6], /^release-post v6\.22\.1 discord: /);
  assert.deepEqual(
    next.map((n) => [n.key, n.clipboard === undefined ? null : n.clipboard.slice(0, 20)]),
    [
      ["x", null],
      ["bluesky", null],
      ["linkedin", thread.ptBr.post.slice(0, 20)],
      ["substack", thread.condensed.slice(0, 20)],
      ["threads", null],
    ],
  );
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
  const base = templateExample();
  const rename = (t) => t.replace("Mission Kit v6.22.1", "Desktop App v6.22.1");
  const thread = {
    ...base,
    product: "Desktop App",
    install: "Download 6.22.1 from the release page",
    condensed: rename(base.condensed),
    ptBr: { post: rename(base.ptBr.post), condensed: rename(base.ptBr.condensed) },
  };
  thread.posts = [
    rename(base.posts[0]),
    ...base.posts.slice(1, 4),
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
      connected: null,
      open: false,
      draftError: null,
      operatorYes: null,
      posted: "u",
      skip: true,
      account: null,
      via: null,
      scheduled: null,
      slot: null,
      cancelled: null,
      help: false,
    },
  );
});

test("Threads, LinkedIn and Substack post URLs are parsed and normalized", () => {
  assert.deepEqual(parseThreadsPostUrl("https://www.threads.net/@dadado/post/DRM8DF9AGUc?xmt=1"), {
    handle: "dadado",
    url: "https://www.threads.com/@dadado/post/DRM8DF9AGUc",
  });
  assert.equal(parseThreadsPostUrl("https://www.threads.com/@dadado"), null);
  assert.deepEqual(
    parseLinkedinPostUrl(
      "https://www.linkedin.com/feed/update/urn:li:activity:7201234567890123456?utm=x",
    ),
    {
      handle: null,
      url: "https://www.linkedin.com/feed/update/urn:li:activity:7201234567890123456/",
    },
  );
  assert.equal(
    parseLinkedinPostUrl(
      "https://www.linkedin.com/posts/missionkit_mission-kit-v6341-activity-7201234567890123456-AbCd?utm_source=share",
    ).handle,
    "missionkit",
  );
  assert.equal(parseLinkedinPostUrl("https://www.linkedin.com/company/missionkit/"), null);
  assert.deepEqual(parseSubstackNoteUrl("https://substack.com/@missionkit/note/c-123456789?r=1"), {
    handle: "missionkit",
    url: "https://substack.com/@missionkit/note/c-123456789",
  });
  assert.equal(parseSubstackNoteUrl("https://substack.com/notes"), null);
  const t = new URL(threadsIntentUrl("Mission Kit v1.0.0: a & b\n→ c"));
  assert.equal(`${t.origin}${t.pathname}`, THREADS_INTENT_BASE);
  assert.equal(t.searchParams.get("text"), "Mission Kit v1.0.0: a & b\n→ c");
});

test("one Typefully draft is recorded on several networks, then one URL each", () => {
  const r = room();
  const all = "x,bluesky,linkedin,substack,threads";
  const bluesky = NETWORKS.find((n) => n.key === "bluesky");
  const standing = bluesky.connectorAuth;
  bluesky.connectorAuth = null;
  try {
    const refused = releasePosts({ ...r, only: "bluesky", via: "typefully", scheduled: "776" });
    assert.equal(refused.failed, 1);
    assert.match(
      refused.lines[0],
      /bluesky: failed: no standing authorization for a connector post on bluesky; .*--operator-yes bluesky/,
    );
    const once = releasePosts({
      ...r,
      only: "bluesky",
      via: "typefully",
      scheduled: "776",
      operatorYes: "bluesky",
    });
    assert.equal(once.failed, 0);
    const yes = JSON.parse(readFileSync(ledgerPath(r.repoRoot, "Mission Kit", "6.22.1"), "utf8"));
    assert.match(yes.networks.bluesky.operatorYes, /^\d{4}-/);
  } finally {
    bluesky.connectorAuth = standing;
  }
  const sched = releasePosts({ ...r, only: all, via: "typefully", scheduled: "777" });
  assert.equal(sched.failed, 0);
  assert.equal(sched.lines.length, 5);
  for (const line of sched.lines) assert.match(line, /scheduled via typefully draft 777/);
  const ledger = JSON.parse(readFileSync(ledgerPath(r.repoRoot, "Mission Kit", "6.22.1"), "utf8"));
  assert.equal(ledger.networks.x.operatorYes, undefined);
  assert.equal(ledger.networks.threads.operatorYes, undefined);
  assert.throws(
    () => releasePosts({ ...r, only: "x", operatorYes: "threads" }),
    /goes with --scheduled/,
  );
  assert.deepEqual(sched.next, []);
  const urls = {
    x: xUrl(1),
    bluesky: "https://bsky.app/profile/missionkit.bsky.social/post/3n3zswdzn422z",
    linkedin: "https://www.linkedin.com/feed/update/urn:li:activity:7201234567890123456/",
    substack: "https://substack.com/@missionkit/note/c-123456789",
    threads: "https://www.threads.com/@dadado/post/DRM8DF9AGUc",
  };
  for (const [key, url] of Object.entries(urls)) {
    const done = releasePosts({ ...r, only: key, via: "typefully", posted: url });
    assert.equal(done.failed, 0, done.lines[0]);
    assert.equal(done.lines[0], `release-post v6.22.1 ${key}: posted via typefully ${url}`);
  }
  const wrong = releasePosts({
    ...r,
    only: "threads",
    posted: "https://www.threads.com/@someone/post/DRM8DF9AGUd",
  });
  assert.match(wrong.lines[0], /posted from someone, expected dadado/);
  assert.throws(() => releasePosts({ ...r, only: "x,bluesky", posted: xUrl(1) }), /one --network/);
});

test("a failed draft puts its networks back to pending, with the error in the line", () => {
  const r = room();
  releasePosts({
    ...r,
    only: "x,linkedin",
    via: "typefully",
    scheduled: "778",
    operatorYes: "linkedin",
  });
  const reset = releasePosts({
    ...r,
    only: "x,linkedin",
    via: "typefully",
    draftError: "quota exhausted",
  });
  assert.equal(reset.failed, 0);
  assert.match(
    reset.lines[0],
    /^release-post v6\.22\.1 x: \(typefully draft 778: quota exhausted\) post 1\/5 /,
  );
  assert.match(reset.lines[1], /linkedin: \(typefully draft 778: quota exhausted\) post 1\/1 /);
  assert.deepEqual(
    reset.next.map((n) => n.key),
    ["x", "linkedin"],
  );
  assert.throws(
    () => releasePosts({ ...r, draftError: "x", via: "typefully" }),
    /--draft-error needs/,
  );
});

test("--connected keeps networks Typefully does not have out of the lines and the pages", () => {
  const r = room();
  const { lines, next } = releasePosts({ ...r, connected: "x,linkedin" });
  assert.match(lines[1], /bluesky: not connected in Typefully; nothing opened/);
  assert.match(lines[4], /threads: not connected in Typefully/);
  assert.deepEqual(
    next.map((n) => n.key),
    ["x", "linkedin"],
  );
  assert.throws(() => releasePosts({ ...r, connected: "x,myspace" }), /unknown network myspace/);
});

test("a thread without pt-BR texts prints what is missing for LinkedIn and Threads", () => {
  const r = room({ ...templateExample(), ptBr: undefined });
  const { lines, failed, next } = releasePosts(r);
  assert.equal(failed, 0);
  assert.match(lines[2], /linkedin: no pt-BR text: add ptBr\.post to the thread file/);
  assert.match(lines[4], /threads: no pt-BR text: add ptBr\.condensed to the thread file/);
  assert.deepEqual(
    next.map((n) => n.key),
    ["x", "bluesky", "substack"],
  );
  assert.equal(releasePosts({ ...r, only: "linkedin" }).failed, 1);
});

test("--open hands the first pending page to the opener, once, and records nothing", async () => {
  const r = room();
  const calls = [];
  const out = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk) => {
    out.push(String(chunk));
    return true;
  };
  let code;
  let codeDone;
  try {
    const argv = ["--version", "6.22.1", "--thread", r.threadPath, "--open"];
    code = await main(argv, r.repoRoot, r.repoRoot, {
      openCompose: (target) => {
        calls.push(target);
        return { ok: true, reason: null };
      },
    });
    releasePosts({
      ...r,
      only: "x,bluesky",
      via: "typefully",
      scheduled: "1",
      operatorYes: "bluesky",
    });
    codeDone = await main(
      ["--version", "6.22.1", "--thread", r.threadPath, "--connected", "x,bluesky", "--open"],
      r.repoRoot,
      r.repoRoot,
      { openCompose: () => assert.fail("nothing is pending") },
    );
  } finally {
    process.stdout.write = write;
  }
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].key, "x");
  assert.equal(calls[0].url, xIntentUrl(templateExample().posts[0]));
  assert.match(out.join(""), /open x: opened https:\/\/x\.com\/intent\/tweet\?text=/);
  assert.equal(codeDone, 0);
  assert.match(out.join(""), /open: nothing pending/);
  const ledger = JSON.parse(readFileSync(ledgerPath(r.repoRoot, "Mission Kit", "6.22.1"), "utf8"));
  assert.deepEqual(Object.keys(ledger.networks).sort(), ["bluesky", "x"]);
});

test("--open reports a refused opener and exits 1", async () => {
  const r = room();
  const out = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk) => {
    out.push(String(chunk));
    return true;
  };
  let code;
  try {
    code = await main(
      ["--version", "6.22.1", "--thread", r.threadPath, "--network", "linkedin", "--open"],
      r.repoRoot,
      r.repoRoot,
      { openCompose: () => ({ ok: false, reason: "not opened (CI); the step is owed" }) },
    );
  } finally {
    process.stdout.write = write;
  }
  assert.equal(code, 1);
  assert.match(out.join(""), /open linkedin: not opened \(CI\); the step is owed/);
});
