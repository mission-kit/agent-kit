#!/usr/bin/env node
/**
 * Release posts: compose-link builder for a release that is already public (ADR
 * 2026-11-21_community-presence-discord-and-release-mirror, amendment 2026-12-05).
 * Factory-only, local, never CI. It validates the release thread the agent wrote
 * (docs/comms-templates/release.md) and prints the compose links the operator clicks.
 * It holds no token, performs no HTTP request and drives no browser: the operator publishes,
 * or a session publishes through a connector and records the result with --via.
 *
 *   node .cursor/scripts/release-mirror.mjs --version 6.22.1 --thread <thread.json>
 *   node .cursor/scripts/release-mirror.mjs --version 6.22.1 --thread <thread.json> \
 *     --network x --posted https://x.com/missionKitAgent/status/<id>
 *
 * X is a thread: one link at a time, post N replying to post N-1, whose id comes from the
 * URL the operator pastes back with --posted. Bluesky's compose link has no reply parameter,
 * so it gets the one condensed post. The ledger under .cursor/comms-drafts/mirror/
 * (gitignored) records each posted URL, so a re-run prints the next link, never a repeat.
 *
 * Thread file: { product, version, install, releaseUrl, site?, posts: string[], condensed? }.
 * Another product (the desktop app, Oligarchy) passes its own --changelog.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CHANGELOG_PATH = "CHANGELOG.md";
const VERSION_RE = /^\d+\.\d+\.\d+$/;

/**
 * X Web Intent. docs.x.com/x-for-websites/web-intents/overview (read 2026-12-13) documents
 * `https://x.com/intent/tweet` and shows `in_reply_to=<post id>` on it for a reply.
 */
export const X_INTENT_BASE = "https://x.com/intent/tweet";
/**
 * Bluesky action intent. bluesky-social/bsky-docs docs/advanced-guides/intent-links.md (read
 * 2026-12-13): only `compose` exists, with a `text` parameter, 300 grapheme clusters. The
 * app's intent handler reads no reply parameter (`at-uri` there is a quote).
 */
export const BLUESKY_INTENT_BASE = "https://bsky.app/intent/compose";

export const X_LIMIT = 280;
export const BLUESKY_LIMIT = 300;
export const MASTODON_LIMIT = 500;

/**
 * One row per network that gets a release post (docs/comms-presence.md "Release post
 * networks"). `shape` thread = every post, chained; condensed = the one condensed post.
 * `gate` non-null means the account does not exist yet and nothing is printed for it.
 */
export const NETWORKS = [
  { key: "x", shape: "thread", account: "missionKitAgent", gate: null },
  { key: "bluesky", shape: "condensed", account: "missionkit.bsky.social", gate: null },
  {
    key: "mastodon",
    shape: "condensed",
    account: null,
    gate: "own instance (to-do c8b-mastodon-instance, deferred 2026-12-05); GoToSocial ships no web compose page, so copy-paste once it exists",
  },
];

/**
 * Connectors a session may publish a release post through (ADR 2026-11-21 community presence,
 * amendment 2026-12-20). This script still performs no request: the session calls the
 * connector and records the result here with --via.
 */
export const CONNECTORS = ["typefully"];

/** Discord gets the release from GitHub repository webhooks, not from this script. */
export const WEBHOOK_ROWS = [
  {
    key: "discord",
    note: "GitHub Release webhook into #releases once a server exists (Discord deferred 2026-12-05)",
  },
];

export function parseArgs(argv) {
  const out = {
    version: null,
    thread: null,
    changelog: null,
    network: null,
    posted: null,
    skip: false,
    account: null,
    via: null,
    scheduled: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const [flag, inline] =
      a.startsWith("--") && a.includes("=")
        ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]
        : [a, undefined];
    const value = () => (inline !== undefined ? inline : argv[++i]);
    if (flag === "--help" || flag === "-h") out.help = true;
    else if (flag === "--skip") out.skip = true;
    else if (flag === "--version") out.version = value();
    else if (flag === "--thread") out.thread = value();
    else if (flag === "--changelog") out.changelog = value();
    else if (flag === "--network") out.network = value();
    else if (flag === "--posted") out.posted = value();
    else if (flag === "--account") out.account = value();
    else if (flag === "--via") out.via = value();
    else if (flag === "--scheduled") out.scheduled = value();
  }
  return out;
}

/** The closed CHANGELOG section for `version`, or null. [Unreleased] never counts. */
export function closedSection(changelog, version) {
  if (!VERSION_RE.test(version ?? "")) return null;
  const lines = changelog.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`## [${version}]`));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith("## [")) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

/** Bluesky counts grapheme clusters; links are counted in full. */
export function graphemeLength(text) {
  return [...graphemes.segment(text)].length;
}

// twitter-text config v3 (read 2026-12-13): 280 weighted, a link counts 23, code points in
// these ranges weigh 1 and every other one (arrows, CJK) weighs 2, an emoji weighs 2.
const X_LIGHT_RANGES = [
  [0, 4351],
  [8192, 8205],
  [8208, 8223],
  [8242, 8247],
];
const X_LINK_LENGTH = 23;
const URL_RE = /https?:\/\/[^\s]+/g;
// X also links a bare domain. This list is wider than needed on purpose: a false match only
// makes the count stricter.
const BARE_DOMAIN_RE =
  /(?<![\w@./-])(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|app|ai|co|me|sh|md|rs|py|so|social|zip)(?:\/[^\s]*)?(?![\w-])/gi;

/** Upper bound of the weighted length X counts for `text`. */
export function xWeightedLength(text) {
  let weight = 0;
  const rest = text
    .normalize("NFC")
    .replace(URL_RE, () => {
      weight += X_LINK_LENGTH;
      return " ";
    })
    .replace(BARE_DOMAIN_RE, () => {
      weight += X_LINK_LENGTH;
      return " ";
    });
  // The two replacements above each left one space in place of a link; X does not count it.
  const links = weight / X_LINK_LENGTH;
  for (const { segment } of graphemes.segment(rest)) {
    if (/\p{Extended_Pictographic}/u.test(segment)) {
      weight += 2;
      continue;
    }
    for (const ch of segment) {
      const cp = ch.codePointAt(0);
      weight += X_LIGHT_RANGES.some(([a, b]) => cp >= a && cp <= b) ? 1 : 2;
    }
  }
  return weight - links;
}

function namesVersion(text, version) {
  const escaped = version.replaceAll(".", "\\.");
  return new RegExp(`(^|[^0-9.])${escaped}($|[^0-9.]|\\.(?![0-9]))`).test(text);
}

/** The condensed post of a thread: its own field, or the single post of a one-post thread. */
export function condensedPost(thread) {
  if (typeof thread.condensed === "string") return thread.condensed;
  return Array.isArray(thread.posts) && thread.posts.length === 1 ? thread.posts[0] : null;
}

/**
 * Every reason the thread cannot be posted, as plain lines; empty means valid. Checks
 * structure, limits and the last post. It does not judge the wording of the hook.
 */
export function validateThread(thread, version) {
  const errors = [];
  const str = (v) => typeof v === "string" && v.trim().length > 0;
  if (!thread || typeof thread !== "object") return ["thread file is not a JSON object"];
  if (!str(thread.product)) errors.push("product is missing");
  if (thread.version !== version)
    errors.push(`thread version ${thread.version ?? "(none)"} is not the release ${version}`);
  if (!str(thread.install)) errors.push("install is missing (the version-pinned command)");
  else if (!namesVersion(thread.install, version)) errors.push(`install does not pin ${version}`);
  if (!str(thread.releaseUrl) || !thread.releaseUrl.startsWith("https://"))
    errors.push("releaseUrl is missing or not https");
  else if (!namesVersion(thread.releaseUrl, version))
    errors.push(`releaseUrl does not name ${version}`);
  if (thread.site !== undefined && !str(thread.site)) errors.push("site is empty");
  if (!Array.isArray(thread.posts) || thread.posts.length === 0) {
    errors.push("posts is missing or empty");
    return errors;
  }
  thread.posts.forEach((post, i) => {
    const tag = `post ${i + 1}`;
    if (!str(post)) {
      errors.push(`${tag} is empty`);
      return;
    }
    if (/\{\{[^}]*\}\}/.test(post)) errors.push(`${tag} has an unresolved {{placeholder}}`);
    const x = xWeightedLength(post);
    if (x > X_LIMIT) errors.push(`${tag} is ${x} weighted characters on X (limit ${X_LIMIT})`);
    const g = graphemeLength(post);
    if (g > BLUESKY_LIMIT) errors.push(`${tag} is ${g} graphemes (Bluesky limit ${BLUESKY_LIMIT})`);
  });
  const last = thread.posts[thread.posts.length - 1];
  if (str(last)) {
    if (str(thread.install) && !last.includes(thread.install))
      errors.push("the last post does not carry the install command");
    if (str(thread.releaseUrl) && !last.includes(thread.releaseUrl))
      errors.push("the last post does not carry the release link");
    if (thread.posts.length > 1 && str(thread.site) && !last.includes(thread.site))
      errors.push("the last post does not carry the site");
  }
  const condensed = condensedPost(thread);
  if (!str(condensed)) {
    errors.push("condensed is missing (one post for the networks without a reply parameter)");
  } else {
    if (/\{\{[^}]*\}\}/.test(condensed)) errors.push("condensed has an unresolved {{placeholder}}");
    const g = graphemeLength(condensed);
    if (g > BLUESKY_LIMIT)
      errors.push(`condensed is ${g} graphemes (Bluesky limit ${BLUESKY_LIMIT})`);
    if ([...condensed].length > MASTODON_LIMIT)
      errors.push(`condensed is over ${MASTODON_LIMIT} characters (Mastodon limit)`);
    if (str(thread.releaseUrl) && !condensed.includes(thread.releaseUrl))
      errors.push("condensed does not carry the release link");
    if (!namesVersion(condensed, version)) errors.push(`condensed does not name ${version}`);
  }
  return errors;
}

/**
 * Percent-encode a query value: a space is %20 and a line break %0A (never `+`), and the
 * characters encodeURIComponent leaves alone (`!'()*`) are encoded too, so a chat or a
 * terminal does not cut the link short at an apostrophe or a bracket.
 */
export function encodeQueryValue(text) {
  return encodeURIComponent(text).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function xIntentUrl(text, inReplyTo) {
  const reply = inReplyTo ? `&in_reply_to=${encodeQueryValue(inReplyTo)}` : "";
  return `${X_INTENT_BASE}?text=${encodeQueryValue(text)}${reply}`;
}

export function blueskyIntentUrl(text) {
  return `${BLUESKY_INTENT_BASE}?text=${encodeQueryValue(text)}`;
}

/** `{ handle, id, url }` from a post URL on x.com or twitter.com (url without tracking), or null. */
export function parseXStatusUrl(url) {
  const m =
    /^https:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d{5,25})(?:[/?#].*)?$/.exec(
      String(url ?? "").trim(),
    );
  return m ? { handle: m[1], id: m[2], url: `https://x.com/${m[1]}/status/${m[2]}` } : null;
}

/** `{ actor, rkey, url }` from a bsky.app post URL, or null. `actor` is a handle or a DID. */
export function parseBlueskyPostUrl(url) {
  const m =
    /^https:\/\/bsky\.app\/profile\/([A-Za-z0-9.:_-]+)\/post\/([a-z0-9]{6,20})(?:[/?#].*)?$/.exec(
      String(url ?? "").trim(),
    );
  return m
    ? { actor: m[1], rkey: m[2], url: `https://bsky.app/profile/${m[1]}/post/${m[2]}` }
    : null;
}

function slug(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function ledgerPath(repoRoot, product, version) {
  return join(repoRoot, ".cursor", "comms-drafts", "mirror", `${slug(product)}-v${version}.json`);
}

export function readLedger(repoRoot, product, version) {
  const file = ledgerPath(repoRoot, product, version);
  if (!existsSync(file)) return { product, version, networks: {} };
  return JSON.parse(readFileSync(file, "utf8"));
}

function writeLedger(repoRoot, ledger) {
  const file = ledgerPath(repoRoot, ledger.product, ledger.version);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
}

function sameAccount(a, b) {
  return String(a).toLowerCase() === String(b).toLowerCase();
}

/**
 * Validate the thread, record a pasted URL or a skip when asked, and return one line per
 * network in registry order: the next compose link, `posted`, `skipped` or `gated`.
 */
export function releasePosts({
  repoRoot,
  version,
  threadPath,
  changelogPath,
  only,
  posted,
  skip = false,
  account,
  via,
  scheduled,
  networks = NETWORKS,
  now = () => new Date(),
}) {
  if (!VERSION_RE.test(version ?? "")) throw new Error("--version X.Y.Z is required");
  if (!threadPath) throw new Error("--thread <file.json> is required (the written release thread)");
  if (posted && !only) throw new Error("--posted needs --network <key>");
  if (posted && skip) throw new Error("--posted and --skip do not go together");
  if (via && !CONNECTORS.includes(via)) throw new Error(`unknown connector ${via}`);
  if (scheduled && (!only || !via))
    throw new Error("--scheduled needs --network <key> and --via <connector>");
  if (scheduled && (posted || skip))
    throw new Error("--scheduled does not go with --posted or --skip");
  if (via && !scheduled && !posted)
    throw new Error("--via needs --scheduled <draft id> or --posted <url>");
  if (only && !networks.some((n) => n.key === only)) throw new Error(`unknown network ${only}`);
  const changelogFile = changelogPath ?? join(repoRoot, CHANGELOG_PATH);
  if (!existsSync(changelogFile)) throw new Error(`no changelog at ${changelogFile}`);
  if (!closedSection(readFileSync(changelogFile, "utf8"), version))
    throw new Error(
      `${changelogFile} has no closed section [${version}]; only a released version gets a release post`,
    );
  if (!existsSync(threadPath)) throw new Error(`no thread file at ${threadPath}`);
  let thread;
  try {
    thread = JSON.parse(readFileSync(threadPath, "utf8"));
  } catch (err) {
    throw new Error(`thread file is not valid JSON: ${err.message}`);
  }
  const errors = validateThread(thread, version);
  if (errors.length > 0) throw new Error(`thread not ready:\n- ${errors.join("\n- ")}`);

  const ledger = readLedger(repoRoot, thread.product, version);
  const condensed = condensedPost(thread);
  const total = thread.posts.length;
  const lines = [];
  let failed = 0;
  let dirty = false;
  for (const n of networks) {
    if (only && n.key !== only) continue;
    const tag = `release-post v${version} ${n.key}:`;
    if (n.gate) {
      if (posted) failed += 1;
      lines.push(`${tag} gated: ${n.gate}`);
      continue;
    }
    const entry = ledger.networks[n.key] ?? { status: "pending", posts: [] };
    const expected = account ?? n.account;
    if (posted) {
      const parsed = n.key === "x" ? parseXStatusUrl(posted) : parseBlueskyPostUrl(posted);
      const who = parsed?.handle ?? parsed?.actor;
      const url = parsed?.url;
      // A connector publishes the whole thread in one call, so one URL completes the network.
      const limit = n.shape === "thread" && !via ? total : 1;
      let reason = null;
      if (!parsed) reason = `not a ${n.key} post URL: ${posted}`;
      else if (!who.startsWith("did:") && !sameAccount(who, expected))
        reason = `posted from ${who}, expected ${expected} (repost from the brand account, or pass --account ${who} to record it as is)`;
      else if (!entry.posts.includes(url) && entry.posts.length >= limit)
        reason = `already complete (${limit}/${limit}); nothing left to record`;
      if (reason) {
        failed += 1;
        lines.push(`${tag} failed: ${reason}`);
        continue;
      }
      if (!entry.posts.includes(url)) {
        entry.posts.push(url);
        entry.status = entry.posts.length >= limit ? "posted" : "in_progress";
        if (via) entry.via = via;
        entry.at = now().toISOString();
        ledger.networks[n.key] = entry;
        dirty = true;
      }
    } else if (scheduled) {
      if (entry.status === "posted") {
        failed += 1;
        lines.push(`${tag} failed: already posted; nothing to schedule`);
        continue;
      }
      entry.status = "scheduled";
      entry.via = via;
      entry.draft = String(scheduled);
      entry.at = now().toISOString();
      ledger.networks[n.key] = entry;
      dirty = true;
    } else if (skip && entry.status !== "posted") {
      entry.status = "skipped";
      entry.at = now().toISOString();
      ledger.networks[n.key] = entry;
      dirty = true;
    }
    const done = entry.posts.length;
    let next;
    if (n.shape === "thread") {
      const text = thread.posts[done];
      const previous = done > 0 ? parseXStatusUrl(entry.posts[done - 1])?.id : undefined;
      next = `post ${done + 1}/${total} (${xWeightedLength(text ?? "")}/${X_LIMIT}) ${xIntentUrl(text ?? "", previous)}`;
    } else {
      next = `post 1/1 (${graphemeLength(condensed)}/${BLUESKY_LIMIT}) ${blueskyIntentUrl(condensed)}`;
    }
    if (entry.status === "posted" && entry.via)
      lines.push(`${tag} posted via ${entry.via} ${entry.posts[0]}`);
    else if (entry.status === "posted")
      lines.push(`${tag} posted ${done}/${done} ${entry.posts[0]}`);
    else if (entry.status === "scheduled")
      lines.push(
        `${tag} scheduled via ${entry.via} draft ${entry.draft}; record the public URL with --via ${entry.via} --posted <url>`,
      );
    else if (entry.status === "skipped")
      lines.push(`${tag} skipped (follow-up line in HANDOFF); to resume: ${next}`);
    else lines.push(`${tag} ${next}`);
  }
  if (dirty) writeLedger(repoRoot, ledger);
  if (!only)
    for (const w of WEBHOOK_ROWS) lines.push(`release-post v${version} ${w.key}: ${w.note}`);
  return { lines, failed };
}

const HELP = `release-mirror: compose links for the posts of an already-public release

  --version X.Y.Z      closed CHANGELOG version, live on npm and the site
  --thread <file>      the written thread: { product, version, install, releaseUrl, site?,
                       posts: [...], condensed? } (docs/comms-templates/release.md)
  --changelog <file>   another product's CHANGELOG.md (default: this repository's)
  --network <key>      one network only (x, bluesky)
  --posted <url>       record the post the operator just published on --network, then print
                       the next link (on X each post replies to the previous one)
  --skip               record the release, or --network, as skipped
  --account <handle>   accept a post from this account instead of the brand account
  --via <connector>    the post went out through a connector (typefully), not a compose link;
                       with --scheduled <draft id> it records the scheduled draft, with
                       --posted <url> it records the published thread as complete

It prints links and keeps a ledger under .cursor/comms-drafts/mirror/. It never posts.
`;

export function main(argv, repoRoot, cwd = process.cwd()) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const abs = (p) => (p && !isAbsolute(p) ? resolve(cwd, p) : p);
  try {
    const { lines, failed } = releasePosts({
      repoRoot,
      version: opts.version,
      threadPath: abs(opts.thread),
      changelogPath: abs(opts.changelog) ?? undefined,
      only: opts.network,
      posted: opts.posted,
      skip: opts.skip,
      account: opts.account,
      via: opts.via ?? undefined,
      scheduled: opts.scheduled ?? undefined,
    });
    process.stdout.write(`${lines.join("\n")}\n`);
    return failed ? 1 : 0;
  } catch (err) {
    process.stderr.write(`${err?.message ?? err}\n`);
    return 1;
  }
}

const isDirect = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirect) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  process.exitCode = main(process.argv.slice(2), root);
}
