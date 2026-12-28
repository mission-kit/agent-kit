#!/usr/bin/env node
/**
 * Release post cadence: when each network gets its post, and whether it may go out at all (ADR
 * 2026-11-21_community-presence-discord-and-release-mirror, amendment 2026-12-25). Factory-only,
 * local, never CI. One send per network, one per hour, from 09:00 Brasília on a business day.
 *
 *   node .cursor/scripts/release-cadence.mjs --version X.Y.Z --thread <file> \
 *     --connected x,linkedin,bluesky,substack,threads --quota <remaining>
 *   node .cursor/scripts/release-cadence.mjs --review [--version X.Y.Z --thread <file>]
 *
 * It only reads: public GET requests (npm, the site, the links of the texts) and the ledger that
 * release-mirror.mjs writes. It holds no token, creates no draft and publishes nothing. The
 * session creates or deletes the drafts through the connector and records each one with
 * release-mirror.mjs.
 *
 * Exit codes: 0 plan printed or nothing to do; 1 held by a check, or drafts to cancel; 2 no quota.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CHANGELOG_PATH,
  closedSection,
  ledgerPath,
  loadThread,
  NETWORKS,
  namesVersion,
  readLedger,
  textFor,
} from "./release-mirror.mjs";

/** Send order: pt-BR opens the day, English from 10:00, Threads (pt-BR) at lunch time. */
export const CADENCE_ORDER = ["linkedin", "bluesky", "x", "threads", "substack"];
/** First hour a language may go out, Brasília time. */
export const EARLIEST_HOUR = { "pt-BR": 9, en: 10 };
/** The first send leaves at least this long to cancel the draft. */
export const MIN_LEAD_MINUTES = 15;
/** Products whose release posts start at a version. The kit has no floor. */
export const FIRST_VERSION = [{ product: /^colony\b/i, version: "0.8.0" }];

const MIRROR_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "release-mirror.mjs");
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
// Brasília is UTC-3 all year: Brazil has had no daylight saving time since 2019.
const BRASILIA_OFFSET_MS = -3 * 60 * MINUTE_MS;
/** National holidays with a fixed date (MM-DD). Good Friday is computed. */
const FIXED_HOLIDAYS = new Set([
  "01-01",
  "04-21",
  "05-01",
  "09-07",
  "10-12",
  "11-02",
  "11-15",
  "11-20",
  "12-25",
]);

/** Brasília calendar day of an instant, as YYYY-MM-DD. */
export function brasiliaDay(date) {
  return new Date(date.getTime() + BRASILIA_OFFSET_MS).toISOString().slice(0, 10);
}

/** The instant of a Brasília wall-clock time. */
export function brasiliaInstant(day, hour, minute) {
  return new Date(
    Date.parse(`${day}T00:00:00Z`) + (hour * 60 + minute) * MINUTE_MS - BRASILIA_OFFSET_MS,
  );
}

function formatBrasilia(date) {
  return new Date(date.getTime() + BRASILIA_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ");
}

function addDays(day, n) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Easter Sunday (Gregorian, Meeus/Jones/Butcher), as YYYY-MM-DD. */
export function easterSunday(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  const two = (v) => String(v).padStart(2, "0");
  return `${year}-${two(Math.floor(n / 31))}-${two((n % 31) + 1)}`;
}

/** Monday to Friday, national holidays out. State and city holidays are not known here. */
export function isBusinessDay(day) {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  if (weekday === 0 || weekday === 6) return false;
  if (FIXED_HOLIDAYS.has(day.slice(5))) return false;
  return day !== addDays(easterSunday(Number(day.slice(0, 4))), -2);
}

/** Varied but stable: the same release and network always give the same minute (3 to 22). */
export function slotMinute(product, version, key) {
  const digest = createHash("sha256").update(`${product}|${version}|${key}`).digest();
  return 3 + (digest.readUInt32BE(0) % 20);
}

export function compareVersions(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/** Hour and minute per network, in send order, for one release. `rows` are NETWORKS rows. */
export function daySlots(product, version, rows) {
  let hour = 0;
  return CADENCE_ORDER.map((key) => rows.find((n) => n.key === key))
    .filter(Boolean)
    .map((n) => {
      hour = Math.max(hour + 1, EARLIEST_HOUR[n.lang]);
      return { key: n.key, lang: n.lang, hour, minute: slotMinute(product, version, n.key) };
    });
}

/**
 * The drafts to create: one per network while the quota covers it. With fewer units than
 * networks, the last unit carries every network left, at the first hour all of them accept.
 */
export function groupByQuota(slots, quota) {
  if (quota <= 0 || slots.length === 0) return [];
  if (quota >= slots.length) return slots.map((s) => ({ ...s, keys: [s.key] }));
  const rest = slots.slice(quota - 1);
  const floor = Math.max(...rest.map((s) => EARLIEST_HOUR[s.lang]));
  const at = rest.find((s) => s.hour >= floor) ?? rest[rest.length - 1];
  return [
    ...slots.slice(0, quota - 1).map((s) => ({ ...s, keys: [s.key] })),
    { hour: at.hour, minute: at.minute, keys: rest.map((s) => s.key) },
  ];
}

/** Put the drafts on the first business day that is free and still leaves the lead time. */
export function placeDrafts(drafts, now, busyDays = new Set()) {
  if (drafts.length === 0) return [];
  let day = brasiliaDay(now);
  for (let i = 0; i < 60; i += 1, day = addDays(day, 1)) {
    if (!isBusinessDay(day) || busyDays.has(day)) continue;
    const placed = drafts.map((d) => ({
      keys: d.keys,
      slot: brasiliaInstant(day, d.hour, d.minute),
    }));
    if (placed[0].slot.getTime() - now.getTime() >= MIN_LEAD_MINUTES * MINUTE_MS) return placed;
  }
  throw new Error("no free business day in the next 60 days");
}

/** Every ledger release-mirror.mjs wrote, for every product. Thread files are left out. */
export function readLedgers(repoRoot) {
  const dir = dirname(ledgerPath(repoRoot, "x", "0.0.0"));
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json") && !f.endsWith(".thread.json"))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")))
    .filter((l) => l.product && l.version && l.networks);
}

const entriesOf = (ledger) => Object.entries(ledger.networks);

/** Drafts still waiting in the connector, across products: they already hold quota. */
export function waitingDrafts(ledgers) {
  const ids = ledgers.flatMap((l) =>
    entriesOf(l)
      .filter(([, e]) => e.status === "scheduled")
      .map(([, e]) => `${e.via}:${e.draft}`),
  );
  return new Set(ids).size;
}

/** Days another release already uses, so two releases never share the same day. */
export function busyDays(ledgers, product, version) {
  return new Set(
    ledgers
      .filter((l) => l.product !== product || l.version !== version)
      .flatMap((l) =>
        entriesOf(l)
          .filter(([, e]) => e.slot && (e.status === "scheduled" || e.status === "posted"))
          .map(([, e]) => brasiliaDay(new Date(e.slot))),
      ),
  );
}

const reached = (ledger) =>
  entriesOf(ledger).some(([, e]) => ["scheduled", "in_progress", "posted"].includes(e.status));

/** Reasons this release may not be posted that need no request; empty means none. */
export function localHolds({ repoRoot, thread, changelog, version, ledgers, rows }) {
  const holds = [];
  const git = join(repoRoot, ".git");
  if (existsSync(git) && statSync(git).isFile())
    holds.push("this is a linked worktree; run from the main checkout, where the ledger is");
  const floor = FIRST_VERSION.find((f) => f.product.test(thread.product));
  if (floor && compareVersions(version, floor.version) < 0)
    holds.push(`${thread.product} gets release posts from ${floor.version} on`);
  const newer = ledgers.find(
    (l) => l.product === thread.product && compareVersions(l.version, version) > 0 && reached(l),
  );
  if (newer) holds.push(`a post of ${newer.version} already went out or is scheduled`);
  const covers = thread.covers ?? [];
  if (!Array.isArray(covers)) holds.push("covers is not a list of versions");
  else {
    for (const v of covers) {
      if (!closedSection(changelog, v)) holds.push(`covers ${v}, which has no closed section`);
      else if (compareVersions(v, version) >= 0) holds.push(`covers ${v}, which is not older`);
      else if (reached(readLedger(repoRoot, thread.product, v)))
        holds.push(`covers ${v}, whose own post already went out or is scheduled`);
    }
    if (!version.endsWith(".0") && !covers.some((v) => String(v).endsWith(".0")))
      holds.push(
        "a patch gets no post of its own; its section goes into the next minor's post (covers names an unposted minor)",
      );
  }
  for (const n of rows)
    if (n.shape !== "thread" && textFor(n, thread) === null)
      holds.push(`${n.key} has no ${n.lang} text`);
  return holds;
}

const NPX_RE = /npx (?:-y |--yes )?((?:@[\w.-]+\/)?[\w.-]+)@(\d+\.\d+\.\d+)/g;

/** Every https link of the texts, without the punctuation that ends a sentence. */
export function linksOf(thread) {
  const texts = [
    thread.releaseUrl,
    thread.site,
    ...thread.posts,
    thread.condensed,
    thread.ptBr?.post,
    thread.ptBr?.condensed,
  ];
  return [
    ...new Set(
      texts
        .filter((t) => typeof t === "string")
        .flatMap((t) => t.match(/https:\/\/[^\s)\]>"'`]+/g) ?? [])
        .map((u) => u.replace(/[.,;:!?]+$/, "")),
    ),
  ];
}

/** GET with one more try on a network error or a 5xx. Never throws. */
async function get(url, fetchImpl) {
  let last = "no answer";
  for (let i = 0; i < 2; i += 1) {
    try {
      const res = await fetchImpl(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status < 500) return { status: res.status, body: await res.text() };
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = err?.cause?.code ?? err?.name ?? "error";
    }
  }
  return { status: 0, body: "", error: last };
}

/** Reasons the release is not live as the texts say; empty means every check passed. */
export async function remoteHolds({ thread, version, fetchImpl = fetch }) {
  const holds = [];
  for (const [, name, pinned] of thread.install.matchAll(NPX_RE)) {
    const res = await get(
      `https://registry.npmjs.org/${name.replace("/", "%2F")}/${pinned}`,
      fetchImpl,
    );
    if (res.status !== 200) {
      holds.push(`npm has no ${name}@${pinned} (${res.error ?? `HTTP ${res.status}`})`);
      continue;
    }
    let meta = null;
    try {
      meta = JSON.parse(res.body);
    } catch {
      // Handled below: a body that is not JSON names no version.
    }
    if (meta?.version !== pinned) holds.push(`npm answer for ${name}@${pinned} is not readable`);
    else if (meta.deprecated) holds.push(`${name}@${pinned} is deprecated on npm`);
  }
  for (const url of linksOf(thread)) {
    const res = await get(url, fetchImpl);
    if (res.status !== 200) holds.push(`${url} answers ${res.error ?? `HTTP ${res.status}`}`);
    else if (url === thread.site && !namesVersion(res.body, version))
      holds.push(`${url} does not show ${version}`);
  }
  return holds;
}

const handoffLine = (version, reason) =>
  `HANDOFF: release-post v${version} held, nothing scheduled: ${reason}. Fix it, then run release-cadence.mjs again.`;

/** Lines and exit code for a release: the drafts to create, or why nothing may go out. */
export async function planCadence({
  repoRoot,
  version,
  threadPath,
  changelogPath,
  connected,
  quota,
  now = new Date(),
  fetchImpl,
  networks = NETWORKS,
}) {
  const tag = `release-post v${version}`;
  const keys = String(connected ?? "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
  if (keys.length === 0)
    throw new Error("--connected <key,..> is required (read from the connector)");
  for (const k of keys)
    if (!networks.some((n) => n.key === k)) throw new Error(`unknown network ${k}`);
  if (!Number.isInteger(quota) || quota < 0)
    throw new Error("--quota <n> is required (the remaining publishing quota of the connector)");
  let release;
  try {
    release = loadThread({ repoRoot, version, threadPath, changelogPath });
  } catch (err) {
    const reason = String(err.message).replaceAll("\n- ", "; ").replace(":;", ":");
    return { code: 1, drafts: [], lines: [`${tag} held: ${reason}`, handoffLine(version, reason)] };
  }
  const { thread, changelog } = release;
  const ledger = readLedger(repoRoot, thread.product, version);
  const ledgers = readLedgers(repoRoot);
  const lines = [];
  const live = networks.filter((n) => keys.includes(n.key) && !n.gate);
  const rows = live.filter((n) => n.connectorAuth);
  for (const n of live)
    if (!n.connectorAuth)
      lines.push(`${tag} ${n.key}: left out, no standing authorization for a connector post`);
  const isOpen = (key) => ["pending", undefined].includes(ledger.networks[key]?.status);
  const slots = daySlots(thread.product, version, rows).filter((s) => isOpen(s.key));
  if (slots.length === 0)
    return { code: 0, drafts: [], lines: [...lines, `${tag}: nothing to schedule`] };

  const open = rows.filter((n) => isOpen(n.key));
  const holds = localHolds({ repoRoot, thread, changelog, version, ledgers, rows: open });
  // The public checks answer a question the local ones already closed: skip them when held.
  if (holds.length === 0) holds.push(...(await remoteHolds({ thread, version, fetchImpl })));
  if (holds.length > 0)
    return {
      code: 1,
      drafts: [],
      lines: [
        ...lines,
        ...holds.map((h) => `${tag} held: ${h}`),
        handoffLine(version, holds.join("; ")),
      ],
    };

  const waiting = waitingDrafts(ledgers);
  const free = quota - waiting;
  if (free <= 0)
    return {
      code: 2,
      drafts: [],
      lines: [
        ...lines,
        `${tag}: no quota (${quota} left, ${waiting} drafts waiting); use the compose pages (release-mirror.mjs --open) for ${slots.map((s) => s.key).join(", ")}`,
      ],
    };
  const drafts = placeDrafts(
    groupByQuota(slots, free),
    now,
    busyDays(ledgers, thread.product, version),
  );
  lines.push(
    `${tag}: ${drafts.length} draft(s) for ${slots.length} network(s); quota ${quota} left, ${waiting} waiting`,
  );
  drafts.forEach((d, i) => {
    lines.push(
      `${tag} draft ${i + 1}/${drafts.length} ${d.keys.join(",")}: ${formatBrasilia(d.slot)} Brasília = ${d.slot.toISOString()}`,
      `  record: node ${MIRROR_SCRIPT} --version ${version} --thread ${threadPath}${changelogPath ? ` --changelog ${changelogPath}` : ""} --network ${d.keys.join(",")} --via typefully --scheduled <draft id> --slot ${d.slot.toISOString()}`,
    );
  });
  return { code: 0, drafts, lines };
}

/**
 * What the ledger still owes for one product: drafts of a version that was replaced or withdrawn
 * (cancel), and drafts whose time has passed (read and record). With a version and its thread,
 * the public checks run again and a failure there counts as withdrawn.
 */
export async function reviewCadence({
  repoRoot,
  product = "Mission Kit",
  changelogPath,
  version,
  threadPath,
  now = new Date(),
  fetchImpl,
}) {
  let withdrawn = [];
  if (version || threadPath) {
    const { thread } = loadThread({ repoRoot, version, threadPath, changelogPath });
    if (thread.product !== product) throw new Error(`the thread is of ${thread.product}`);
    withdrawn = await remoteHolds({ thread, version, fetchImpl });
  }
  const changelogFile = changelogPath ?? join(repoRoot, CHANGELOG_PATH);
  if (!existsSync(changelogFile)) throw new Error(`no changelog at ${changelogFile}`);
  const latest = [...readFileSync(changelogFile, "utf8").matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)]
    .map((m) => m[1])
    .sort(compareVersions)
    .at(-1);
  const lines = [];
  let cancel = 0;
  for (const l of readLedgers(repoRoot).filter((x) => x.product === product)) {
    let reason = null;
    if (latest && compareVersions(latest, l.version) > 0) reason = `replaced by ${latest}`;
    else if (l.version === version && withdrawn.length > 0) reason = withdrawn.join("; ");
    const drafts = new Map();
    for (const [key, e] of entriesOf(l)) {
      if (e.status !== "scheduled") continue;
      const id = `${e.via} draft ${e.draft}`;
      drafts.set(id, { ...e, keys: [...(drafts.get(id)?.keys ?? []), key] });
    }
    for (const [id, d] of drafts) {
      const tag = `release-post v${l.version} ${d.keys.join(",")}: ${id}`;
      const when = d.slot ? `${formatBrasilia(new Date(d.slot))} Brasília` : "time not recorded";
      const past = d.slot && Date.parse(d.slot) <= now.getTime();
      if (past) lines.push(`${tag} (${when}): read it, then record --posted or --draft-error`);
      else if (reason) {
        cancel += 1;
        const first = d.slot ? "" : "read it first; if it is not published, ";
        lines.push(
          `${tag} (${when}): ${first}delete it, then record --network ${d.keys.join(",")} --via ${d.via} --cancelled "${reason}"`,
        );
      } else lines.push(`${tag} (${when}): waiting`);
    }
  }
  if (lines.length === 0) lines.push(`release-post ${product}: no draft waiting`);
  return { code: cancel > 0 ? 1 : 0, lines };
}

const HELP = `release-cadence: when each network gets the post of an already-public release

  --version X.Y.Z --thread <file>   the release and its written thread
  --connected <key,..>              networks connected in the scheduler, as the session read them
  --quota <n>                       publishing quota left, as the session read it
  --review                          list drafts to cancel (version replaced) or to record; with
                                    --version and --thread, also check that the release is still up
  --product <name>                  with --review: another product (default Mission Kit)
  --changelog <file>                another product's CHANGELOG.md

It prints a plan. It creates no draft, holds no token and never posts.
Exit 0: plan or nothing to do. Exit 1: held, or drafts to cancel. Exit 2: no quota.
`;

export async function main(argv, repoRoot, cwd = process.cwd(), deps = {}) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const [flag, ...inline] = argv[i].split("=");
    const name = flag.replace(/^--/, "");
    if (name === "help" || flag === "-h") opts.help = true;
    else if (name === "review") opts.review = true;
    else if (
      ["version", "thread", "connected", "quota", "product", "changelog"].includes(name) &&
      flag.startsWith("--")
    )
      opts[name] = inline.length > 0 ? inline.join("=") : argv[++i];
    else {
      process.stderr.write(`unknown argument ${argv[i]}\n`);
      return 1;
    }
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const abs = (p) => (p && !isAbsolute(p) ? resolve(cwd, p) : p);
  const shared = {
    repoRoot,
    version: opts.version,
    threadPath: abs(opts.thread),
    changelogPath: abs(opts.changelog),
    ...deps,
  };
  try {
    const { code, lines } = opts.review
      ? await reviewCadence({ ...shared, product: opts.product })
      : await planCadence({
          ...shared,
          connected: opts.connected,
          quota: opts.quota === undefined ? undefined : Number(opts.quota),
        });
    process.stdout.write(`${lines.join("\n")}\n`);
    return code;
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
