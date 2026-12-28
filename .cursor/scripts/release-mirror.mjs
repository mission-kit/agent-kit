#!/usr/bin/env node
/**
 * Release posts: compose-link builder for a release that is already public (ADR
 * 2026-11-21_community-presence-discord-and-release-mirror, amendments 2026-12-05, 2026-12-20
 * and 2026-12-20b). Factory-only, local, never CI. It validates the release thread the agent
 * wrote (docs/comms-templates/release.md) and prints the compose links the operator clicks.
 * It holds no token and performs no HTTP request: the operator publishes, or a session
 * publishes through the Typefully connector and records the result with --via. With --open,
 * in an attended desktop session, release-compose-open.mjs copies one text and opens one page.
 *
 *   node .cursor/scripts/release-mirror.mjs --version 6.22.1 --thread <thread.json>
 *   node .cursor/scripts/release-mirror.mjs --version 6.22.1 --thread <thread.json> \
 *     --network x --posted https://x.com/missionKitAgent/status/<id>
 *
 * X is a thread: one link at a time, post N replying to post N-1, whose id comes from the
 * URL the operator pastes back with --posted. Bluesky, Threads and Substack get the one
 * condensed post (Threads in pt-BR); LinkedIn gets the one pt-BR post. LinkedIn and Substack
 * have no compose link that takes text, so their text goes on the clipboard. The ledger under .cursor/comms-drafts/mirror/
 * (gitignored) records each posted URL, so a re-run prints the next link, never a repeat.
 * When each network gets its post is release-cadence.mjs (amendment 2026-12-25), which reads
 * the --slot recorded here.
 *
 * Thread file: { product, version, install, releaseUrl, site?, posts: string[], condensed?,
 * ptBr?: { post, condensed } }. Post 1 and every condensed post open with "<product> v<version>".
 * Another product (the desktop app, Oligarchy) passes its own --changelog.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { KIT_PATHS } from "../../dashboard/lib/kit-paths.mjs";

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
/**
 * Threads post intent. developers.facebook.com/documentation/threads/threads-web-intents (read
 * 2026-12-20): `https://www.threads.com/intent/post` with `text`; the page lists no text limit
 * and does not map a post URL to the `reply_post_shortcode` it takes, so no chain.
 */
export const THREADS_INTENT_BASE = "https://www.threads.com/intent/post";
/**
 * LinkedIn's documented share dialog takes a URL only and posts as a member. The company page
 * composer lives on the page admin; this path is not documented by LinkedIn (2026-12-20).
 */
export const LINKEDIN_PAGE_URL =
  "https://www.linkedin.com/company/missionkit/admin/page-posts/published/";
/** Substack documents `substack.com/notes` and no text parameter (support pages, 2026-12-20). */
export const SUBSTACK_NOTES_URL = "https://substack.com/notes";

export const X_LIMIT = 280;
export const BLUESKY_LIMIT = 300;
export const MASTODON_LIMIT = 500;
export const THREADS_LIMIT = 500;
export const LINKEDIN_LIMIT = 3000;

/**
 * One row per network that gets a release post (docs/comms-presence.md "Release post
 * networks"). `shape` thread = every post, chained; condensed = the one condensed post; long =
 * the one long post. `lang` picks the text (pt-BR comes from the thread's `ptBr`). `compose`
 * intent = a link that carries the text; clipboard = the text is copied and `page` opens.
 * `gate` non-null means nothing is printed for the row. `connectorAuth` names the standing
 * operator authorization for scheduling the row through a connector; null means the first
 * connector post there needs the operator's yes in that session (--operator-yes), while its
 * compose page, where she posts herself, stays open (amendment 2026-12-20b).
 */
export const NETWORKS = [
  {
    key: "x",
    shape: "thread",
    lang: "en",
    compose: "intent",
    account: "missionKitAgent",
    connectorAuth:
      "operator 2026-12-20, AskUserQuestion answer Publica sozinho (amendment 2026-12-20)",
    gate: null,
  },
  {
    key: "bluesky",
    shape: "condensed",
    lang: "en",
    compose: "intent",
    account: "missionkit.bsky.social",
    connectorAuth:
      "operator 2026-12-21, AskUserQuestion release-post-networks answer Schedule them too (v6.35.0)",
    gate: null,
  },
  {
    key: "linkedin",
    shape: "long",
    lang: "pt-BR",
    compose: "clipboard",
    page: LINKEDIN_PAGE_URL,
    account: "missionkit",
    connectorAuth:
      "operator 2026-12-21, AskUserQuestion release-post-networks answer Schedule them too (v6.35.0)",
    gate: null,
  },
  {
    key: "substack",
    shape: "condensed",
    lang: "en",
    compose: "clipboard",
    page: SUBSTACK_NOTES_URL,
    account: "missionkit",
    connectorAuth:
      "operator 2026-12-21, AskUserQuestion release-post-networks answer Schedule them too (v6.35.0)",
    gate: null,
  },
  {
    key: "threads",
    shape: "condensed",
    lang: "pt-BR",
    compose: "intent",
    account: "dadado",
    connectorAuth:
      "operator 2026-12-21, AskUserQuestion release-post-networks answer Schedule them too (v6.35.0)",
    gate: null,
  },
  {
    key: "mastodon",
    shape: "condensed",
    lang: "en",
    compose: "clipboard",
    account: null,
    connectorAuth: null,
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
    connected: null,
    open: false,
    draftError: null,
    operatorYes: null,
    posted: null,
    skip: false,
    account: null,
    via: null,
    scheduled: null,
    slot: null,
    cancelled: null,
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
    else if (flag === "--open") out.open = true;
    else if (flag === "--connected") out.connected = value();
    else if (flag === "--draft-error") out.draftError = value();
    else if (flag === "--operator-yes") out.operatorYes = value();
    else if (flag === "--version") out.version = value();
    else if (flag === "--thread") out.thread = value();
    else if (flag === "--changelog") out.changelog = value();
    else if (flag === "--network") out.network = value();
    else if (flag === "--posted") out.posted = value();
    else if (flag === "--account") out.account = value();
    else if (flag === "--via") out.via = value();
    else if (flag === "--scheduled") out.scheduled = value();
    else if (flag === "--slot") out.slot = value();
    else if (flag === "--cancelled") out.cancelled = value();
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

export function namesVersion(text, version) {
  const escaped = version.replaceAll(".", "\\.");
  return new RegExp(`(^|[^0-9.])${escaped}($|[^0-9.]|\\.(?![0-9]))`).test(text);
}

/** What post 1 and every condensed post open with: "<product> v<version>". */
export function versionLead(thread, version) {
  return `${thread?.product ?? ""} v${version}`;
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
  const lead = versionLead(thread, version);
  if (str(thread.product) && str(thread.posts[0]) && !thread.posts[0].startsWith(lead))
    errors.push(`post 1 does not open with "${lead}"`);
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
    if (str(thread.product) && !condensed.startsWith(lead))
      errors.push(`condensed does not open with "${lead}"`);
  }
  if (thread.ptBr !== undefined) {
    const pt = thread.ptBr;
    if (!pt || typeof pt !== "object") errors.push("ptBr is not an object { post, condensed }");
    else {
      const rows = [
        ["ptBr.post", pt.post, LINKEDIN_LIMIT, "LinkedIn"],
        ["ptBr.condensed", pt.condensed, THREADS_LIMIT, "Threads"],
      ];
      for (const [tag, text, limit, network] of rows) {
        if (!str(text)) {
          errors.push(`${tag} is missing`);
          continue;
        }
        if (/\{\{[^}]*\}\}/.test(text)) errors.push(`${tag} has an unresolved {{placeholder}}`);
        const n = [...text].length;
        if (n > limit) errors.push(`${tag} is ${n} characters (${network} limit ${limit})`);
        if (str(thread.product) && !text.startsWith(lead))
          errors.push(`${tag} does not open with "${lead}"`);
        if (str(thread.releaseUrl) && !text.includes(thread.releaseUrl))
          errors.push(`${tag} does not carry the release link`);
      }
    }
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

export function threadsIntentUrl(text) {
  return `${THREADS_INTENT_BASE}?text=${encodeQueryValue(text)}`;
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

/** `{ handle, url }` from a Threads post URL (threads.com or threads.net), or null. */
export function parseThreadsPostUrl(url) {
  const m =
    /^https:\/\/(?:www\.)?threads\.(?:com|net)\/@([A-Za-z0-9._]{1,30})\/post\/([A-Za-z0-9_-]{5,20})(?:[/?#].*)?$/.exec(
      String(url ?? "").trim(),
    );
  return m ? { handle: m[1], url: `https://www.threads.com/@${m[1]}/post/${m[2]}` } : null;
}

/**
 * `{ handle, url }` from a LinkedIn post URL, or null. A feed/update URN names no account
 * (handle null); a /posts/<slug>_... URL names the page or member slug.
 */
export function parseLinkedinPostUrl(url) {
  const raw = String(url ?? "").trim();
  const urn =
    /^https:\/\/(?:www\.)?linkedin\.com\/feed\/update\/(urn:li:(?:activity|share|ugcPost):\d{5,25})\/?(?:[?#].*)?$/.exec(
      raw,
    );
  if (urn) return { handle: null, url: `https://www.linkedin.com/feed/update/${urn[1]}/` };
  const post =
    /^https:\/\/(?:www\.)?linkedin\.com\/posts\/([A-Za-z0-9-]+)_([A-Za-z0-9_-]+?(?:activity|share|ugcPost)-\d{5,25}[A-Za-z0-9_-]*)\/?(?:[?#].*)?$/.exec(
      raw,
    );
  return post
    ? { handle: post[1], url: `https://www.linkedin.com/posts/${post[1]}_${post[2]}/` }
    : null;
}

/** `{ handle, url }` from a Substack note URL (substack.com/@handle/note/c-<id>), or null. */
export function parseSubstackNoteUrl(url) {
  const m =
    /^https:\/\/substack\.com\/@([A-Za-z0-9_-]{1,40})\/note\/(c-\d{3,20})(?:[/?#].*)?$/.exec(
      String(url ?? "").trim(),
    );
  return m ? { handle: m[1], url: `https://substack.com/@${m[1]}/note/${m[2]}` } : null;
}

const URL_PARSERS = {
  x: parseXStatusUrl,
  bluesky: (u) => {
    const p = parseBlueskyPostUrl(u);
    return p ? { handle: p.actor, url: p.url } : null;
  },
  threads: parseThreadsPostUrl,
  linkedin: parseLinkedinPostUrl,
  substack: parseSubstackNoteUrl,
};

/** The text a network posts from `thread`, or null when the thread has none for it. */
export function textFor(network, thread) {
  if (network.lang === "pt-BR")
    return (network.shape === "long" ? thread.ptBr?.post : thread.ptBr?.condensed) ?? null;
  return condensedPost(thread);
}

/** `{ url, clipboard? }` for one pending post of a non-thread network. */
export function composeFor(network, text) {
  if (network.compose === "clipboard") return { url: network.page, clipboard: text };
  if (network.key === "threads") return { url: threadsIntentUrl(text) };
  return { url: blueskyIntentUrl(text) };
}

function limitFor(network) {
  if (network.key === "threads") return THREADS_LIMIT;
  if (network.key === "linkedin") return LINKEDIN_LIMIT;
  return BLUESKY_LIMIT;
}

function slug(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function ledgerPath(repoRoot, product, version) {
  const name = `${slug(product)}-v${version}.json`;
  return join(repoRoot, KIT_PATHS.local.commsDrafts, "mirror", name);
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
 * The written thread of a closed CHANGELOG version, checked. Throws with every reason when the
 * version is not closed or the thread is not ready.
 */
export function loadThread({ repoRoot, version, threadPath, changelogPath }) {
  if (!VERSION_RE.test(version ?? "")) throw new Error("--version X.Y.Z is required");
  if (!threadPath) throw new Error("--thread <file.json> is required (the written release thread)");
  const changelogFile = changelogPath ?? join(repoRoot, CHANGELOG_PATH);
  if (!existsSync(changelogFile)) throw new Error(`no changelog at ${changelogFile}`);
  const changelog = readFileSync(changelogFile, "utf8");
  if (!closedSection(changelog, version))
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
  return { thread, changelog };
}

/**
 * Validate the thread, record a pasted URL, a scheduled draft, a cancelled draft, a draft error
 * or a skip when asked, and return one line per network in registry order: the next compose
 * link, `posted`, `scheduled`, `cancelled`, `skipped`, `gated` or `not connected`. `next` lists the pending compose pages
 * in that order (what --open opens, one per run).
 */
export function releasePosts({
  repoRoot,
  version,
  threadPath,
  changelogPath,
  only,
  connected,
  posted,
  skip = false,
  account,
  via,
  scheduled,
  slot,
  cancelled,
  draftError,
  operatorYes,
  networks = NETWORKS,
  now = () => new Date(),
}) {
  if (!VERSION_RE.test(version ?? "")) throw new Error("--version X.Y.Z is required");
  if (!threadPath) throw new Error("--thread <file.json> is required (the written release thread)");
  const onlyKeys = only
    ? String(only)
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean)
    : null;
  const yesKeys = operatorYes
    ? String(operatorYes)
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean)
    : [];
  if (yesKeys.length > 0 && !scheduled) throw new Error("--operator-yes goes with --scheduled");
  const connectedKeys = connected
    ? String(connected)
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean)
    : null;
  if (posted && !onlyKeys) throw new Error("--posted needs --network <key>");
  if (posted && onlyKeys.length !== 1) throw new Error("--posted takes one --network");
  if (posted && skip) throw new Error("--posted and --skip do not go together");
  if (via && !CONNECTORS.includes(via)) throw new Error(`unknown connector ${via}`);
  if (scheduled && (!onlyKeys || !via))
    throw new Error("--scheduled needs --network <key[,key...]> and --via <connector>");
  if (scheduled && (posted || skip))
    throw new Error("--scheduled does not go with --posted or --skip");
  if (draftError && (!onlyKeys || !via))
    throw new Error("--draft-error needs --network <key[,key...]> and --via <connector>");
  if (draftError && (posted || skip || scheduled))
    throw new Error("--draft-error does not go with --posted, --skip or --scheduled");
  if (cancelled && (!onlyKeys || !via))
    throw new Error("--cancelled needs --network <key[,key...]> and --via <connector>");
  if (cancelled && (posted || skip || scheduled || draftError))
    throw new Error("--cancelled does not go with --posted, --skip, --scheduled or --draft-error");
  if (slot && !scheduled) throw new Error("--slot goes with --scheduled");
  if (slot && Number.isNaN(Date.parse(slot))) throw new Error(`--slot is not a date: ${slot}`);
  if (via && !scheduled && !posted && !draftError && !cancelled)
    throw new Error(
      "--via needs --scheduled <draft id>, --posted <url>, --draft-error <reason> or --cancelled <reason>",
    );
  for (const k of [...(onlyKeys ?? []), ...(connectedKeys ?? []), ...yesKeys])
    if (!networks.some((n) => n.key === k)) throw new Error(`unknown network ${k}`);
  const { thread } = loadThread({ repoRoot, version, threadPath, changelogPath });

  const ledger = readLedger(repoRoot, thread.product, version);
  const total = thread.posts.length;
  const lines = [];
  const next = [];
  let failed = 0;
  let dirty = false;
  const stamp = () => now().toISOString();
  for (const n of networks) {
    if (onlyKeys && !onlyKeys.includes(n.key)) continue;
    const tag = `release-post v${version} ${n.key}:`;
    if (n.gate) {
      if (posted || scheduled || draftError || cancelled) failed += 1;
      lines.push(`${tag} gated: ${n.gate}`);
      continue;
    }
    if (connectedKeys && !connectedKeys.includes(n.key) && !onlyKeys) {
      lines.push(`${tag} not connected in Typefully; nothing opened`);
      continue;
    }
    const text = n.shape === "thread" ? null : textFor(n, thread);
    if (n.shape !== "thread" && text === null) {
      if (onlyKeys) failed += 1;
      lines.push(
        `${tag} no ${n.lang} text: add ptBr.${n.shape === "long" ? "post" : "condensed"} to the thread file`,
      );
      continue;
    }
    const entry = ledger.networks[n.key] ?? { status: "pending", posts: [] };
    const expected = account ?? n.account;
    if (posted) {
      const parsed = URL_PARSERS[n.key]?.(posted) ?? null;
      const who = parsed?.handle;
      const url = parsed?.url;
      // A connector publishes the whole thread in one call, so one URL completes the network.
      const limit = n.shape === "thread" && !via ? total : 1;
      let reason = null;
      if (!parsed) reason = `not a ${n.key} post URL: ${posted}`;
      else if (who && !who.startsWith("did:") && !sameAccount(who, expected))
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
        entry.at = stamp();
        ledger.networks[n.key] = entry;
        dirty = true;
      }
    } else if (scheduled) {
      if (entry.status === "posted") {
        failed += 1;
        lines.push(`${tag} failed: already posted; nothing to schedule`);
        continue;
      }
      if (entry.status === "cancelled") {
        failed += 1;
        lines.push(`${tag} failed: cancelled (${entry.error}); nothing to schedule`);
        continue;
      }
      if (!n.connectorAuth && !yesKeys.includes(n.key)) {
        failed += 1;
        lines.push(
          `${tag} failed: no standing authorization for a connector post on ${n.key}; leave it out of the draft and open its compose page, or ask the operator and pass --operator-yes ${n.key}`,
        );
        continue;
      }
      if (!n.connectorAuth) entry.operatorYes = stamp();
      entry.status = "scheduled";
      entry.via = via;
      entry.draft = String(scheduled);
      if (slot) entry.slot = new Date(slot).toISOString();
      entry.at = stamp();
      ledger.networks[n.key] = entry;
      dirty = true;
    } else if (draftError) {
      if (entry.status === "scheduled") {
        entry.status = entry.posts.length > 0 ? "in_progress" : "pending";
        entry.error = `${via} draft ${entry.draft}: ${draftError}`;
        delete entry.draft;
        delete entry.slot;
        entry.at = stamp();
        ledger.networks[n.key] = entry;
        dirty = true;
      }
    } else if (cancelled) {
      // Only a draft still waiting in the connector can be cancelled; a published post stays posted.
      if (entry.status !== "scheduled") {
        failed += 1;
        lines.push(`${tag} failed: ${entry.status}, not scheduled; nothing to cancel`);
        continue;
      }
      entry.status = "cancelled";
      entry.error = `${via} draft ${entry.draft}: ${cancelled}`;
      entry.at = stamp();
      ledger.networks[n.key] = entry;
      dirty = true;
    } else if (skip && entry.status !== "posted" && entry.status !== "cancelled") {
      entry.status = "skipped";
      entry.at = stamp();
      ledger.networks[n.key] = entry;
      dirty = true;
    }
    const done = entry.posts.length;
    let link;
    let compose;
    if (n.shape === "thread") {
      const post = thread.posts[done];
      const previous = done > 0 ? parseXStatusUrl(entry.posts[done - 1])?.id : undefined;
      compose = { url: xIntentUrl(post ?? "", previous) };
      link = `post ${done + 1}/${total} (${xWeightedLength(post ?? "")}/${X_LIMIT}) ${compose.url}`;
    } else {
      compose = composeFor(n, text);
      const size = n.key === "bluesky" ? graphemeLength(text) : [...text].length;
      const how =
        compose.clipboard !== undefined ? `copy the text, then open ${compose.url}` : compose.url;
      link = `post 1/1 (${size}/${limitFor(n)}) ${how}`;
    }
    const pending = entry.status === "pending" || entry.status === "in_progress";
    if (entry.status === "posted" && entry.via)
      lines.push(`${tag} posted via ${entry.via} ${entry.posts[0]}`);
    else if (entry.status === "posted")
      lines.push(`${tag} posted ${done}/${done} ${entry.posts[0]}`);
    else if (entry.status === "scheduled")
      lines.push(
        `${tag} scheduled via ${entry.via} draft ${entry.draft}${entry.slot ? ` for ${entry.slot}` : ""}; record the public URL with --via ${entry.via} --posted <url>`,
      );
    else if (entry.status === "cancelled")
      lines.push(`${tag} cancelled (${entry.error}); the next release post covers it`);
    else if (entry.status === "skipped")
      lines.push(`${tag} skipped (follow-up line in HANDOFF); to resume: ${link}`);
    else lines.push(`${tag} ${entry.error && done === 0 ? `(${entry.error}) ` : ""}${link}`);
    if (pending) next.push({ key: n.key, ...compose });
  }
  if (dirty) writeLedger(repoRoot, ledger);
  if (!onlyKeys)
    for (const w of WEBHOOK_ROWS) lines.push(`release-post v${version} ${w.key}: ${w.note}`);
  return { lines, failed, next };
}

const HELP = `release-mirror: compose links for the posts of an already-public release

  --version X.Y.Z       closed CHANGELOG version, live on npm and the site
  --thread <file>       the written thread: { product, version, install, releaseUrl, site?,
                        posts: [...], condensed?, ptBr?: { post, condensed } }
                        (docs/comms-templates/release.md)
  --changelog <file>    another product's CHANGELOG.md (default: this repository's)
  --network <key[,..]>  only these networks (x, bluesky, linkedin, substack, threads);
                        --posted takes one
  --connected <key,..>  the networks connected in Typefully, as the session read them; the
                        others print "not connected" and are never opened
  --posted <url>        record the post the operator just published on --network, then print
                        the next link (on X each post replies to the previous one)
  --skip                record the release, or --network, as skipped
  --account <handle>    accept a post from this account instead of the brand account
  --via <connector>     the post went out through a connector (typefully), not a compose link;
                        with --scheduled <draft id> it records one draft on every --network,
                        with --posted <url> it records the published post as complete,
                        with --draft-error <reason> it puts a scheduled network back to pending,
                        with --cancelled <reason> it records a draft the session deleted
  --slot <ISO time>     with --scheduled: when the draft goes out (release-cadence.mjs prints it)
  --operator-yes <key,..> with --scheduled: the operator said yes in this session to a
                        connector post on these networks (rows without a standing authorization)
  --open                attended desktop only: copy the text of the next pending network when
                        its page takes no text, then open its compose page; one network per run.
                        CI, a headless run or the run-plan-all ship lane open nothing.

It prints links and keeps a ledger under ${KIT_PATHS.local.commsDrafts}/mirror/. It never posts.
`;

export async function main(argv, repoRoot, cwd = process.cwd(), deps = {}) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const abs = (p) => (p && !isAbsolute(p) ? resolve(cwd, p) : p);
  try {
    const { lines, failed, next } = releasePosts({
      repoRoot,
      version: opts.version,
      threadPath: abs(opts.thread),
      changelogPath: abs(opts.changelog) ?? undefined,
      only: opts.network,
      connected: opts.connected ?? undefined,
      posted: opts.posted,
      skip: opts.skip,
      account: opts.account,
      via: opts.via ?? undefined,
      scheduled: opts.scheduled ?? undefined,
      slot: opts.slot ?? undefined,
      cancelled: opts.cancelled ?? undefined,
      draftError: opts.draftError ?? undefined,
      operatorYes: opts.operatorYes ?? undefined,
    });
    process.stdout.write(`${lines.join("\n")}\n`);
    if (!opts.open) return failed ? 1 : 0;
    if (next.length === 0) {
      process.stdout.write(`release-post v${opts.version} open: nothing pending\n`);
      return failed ? 1 : 0;
    }
    const openCompose =
      deps.openCompose ?? (await import("./release-compose-open.mjs")).openCompose;
    const target = next[0];
    const result = openCompose(target);
    const copied = target.clipboard !== undefined ? "text copied, " : "";
    process.stdout.write(
      result.ok
        ? `release-post v${opts.version} open ${target.key}: ${copied}opened ${target.url}; publish, then --network ${target.key} --posted <url>\n`
        : `release-post v${opts.version} open ${target.key}: ${result.reason}\n`,
    );
    return failed || !result.ok ? 1 : 0;
  } catch (err) {
    process.stderr.write(`${err?.message ?? err}\n`);
    return 1;
  }
}

const isDirect = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirect) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  process.exitCode = await main(process.argv.slice(2), root);
}
