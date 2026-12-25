/**
 * HANDOFF growth contract (ADR `2026-09-20_contract-read-budget-and-laziness`,
 * Phase 4 and Amend 2026-12-24).
 *
 * `.cursor/HANDOFF.md` grows because every tick adds a dated entry. The prune
 * moves entries to an archive, whole, and only those that are both closed (their
 * title says so) and free of anything that reads as open: a gate, a deadline, a
 * prohibition, a pending item. In doubt the entry stays. No line is shortened.
 *
 * State fields (what Mission Control, the queue and the ship lane read) and
 * their nested rows never move, whatever their length: an over-long one is
 * reported.
 */

/** Labels of `- **Label:** value` fields (or nested blocks) that never move. */
export const HANDOFF_MACHINE_FIELD_LABELS: readonly string[] = [
  "Plan",
  "Last updated",
  "Mode",
  "Phase completed",
  "Next phase",
  "Completed to-dos",
  "Next to-dos",
  "Parked plans",
  "Backlog plans",
  "Run queue",
  "Queue cursor",
  "Queue status",
  "Queue outcomes",
  "Queue outcomes anteriores",
  "Ship auth",
  "Ship runbook",
  "Confirmed backlog",
  "Backlog",
  "Progress",
  "In progress",
  "Pending",
  "Blockers",
  "Last staging",
  "Promoted to production",
  "Older history",
  "Gaps",
  "Instruction for the next agent",
];

/**
 * Headings that start the always-preserved trailing region. Matched by
 * prefix (case-sensitive) so "## Files Touched (this session, cumulative)"
 * still matches "## Files Touched".
 */
export const HANDOFF_FIXED_SECTION_HEADING_PREFIXES: readonly string[] = [
  "## Work Status",
  "## Session Context",
  "## Files Touched",
  "## Decisions Made",
  "## Issues Found",
  "## Run queue (multi-plan only)",
];

/** Growth-contract limits (bytes/lines/longest-line only; no token units). */
export const HANDOFF_MAX_LINES = 200;
export const HANDOFF_MAX_LINE_LENGTH = 2000;

interface Chunk {
  lines: string[];
  /** True when the first line is a machine-field bullet (never pruned). */
  isMachineField: boolean;
}

/** A title with one of these says the entry is finished. */
const CLOSED_TITLE_RE =
  /(?<![\p{L}\d_])(done|completed|shipped|merged|landed|released|closed|archived|dropped|superseded|conclu[ií]d[oa]s?|entregues?|encerrad[oa]s?|finalizad[oa]s?|arquivad[oa]s?)(?![\p{L}\d_])/iu;

/**
 * Words that can mark an open item, a deadline, a prohibition or a gate
 * (English and Portuguese). Broad on purpose: a false match only leaves a
 * closed entry in the file.
 */
const OPEN_MARKER_RE = new RegExp(
  `(?<![\\p{L}\\d_])(?:${[
    "start here|open|opened|owed?|owes|pending|todo|fixme|next|in[ _]progress|partial(?:ly)?",
    "blocked|blockers?|blocking|deferred|parked|paused|on hold|holds?|stop(?:s|ped)?|gates?|gated|asks?|asked|hitl\\w*",
    "not|never|no longer|cannot|can't|don't|doesn't|won't|must|should|shall|avoid|forbidden|only (?:after|when|if|with)",
    "until|before|deadlines?|due|expires?|by \\d|waits?|waiting|awaits?|awaiting|needs?|needed|requires?|required",
    "remains?|remaining|left|residuals?|follow-?ups?|unresolved|unverified|untested|unpushed|uncommitted|missing|settle|decide|decision pending|risks?|warnings?|fail(?:s|ed|ing|ure)?|broken|revert|retry|recheck|confirm|later|soon|tomorrow",
    "abert[oa]s?|pendentes?|pendências?|faltam?|faltando|aguarda\\w*|prazos?|até|nunca|não|nao|sem|antes|precisa\\w*|deve\\w*|bloquead[oa]s?|adiad[oa]s?|parcial|próxim[oa]s?|depende\\w*|proibid[oa]s?|perguntar|decidir|decisão|vence\\w*|amanhã|parad[oa]s?|falh\\w+|risco",
    "pendientes?|abiert[oa]s?|nunca|hasta",
  ].join("|")})(?![\\p{L}\\d_])|\\[ \\]|\\?`,
  "iu",
);

/** `3/12`: work left. `5/5` is not. Dates such as `24/12` read as open or closed by the same rule. */
function hasUnfinishedCount(text: string): boolean {
  return [...text.matchAll(/(?<![\w/#.-])(\d{1,3})\/(\d{1,3})(?![\w/])/g)].some(
    (m) => Number(m[1]) !== Number(m[2]),
  );
}

function hasDateFrom(text: string, today: string): boolean {
  return [...text.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].some((m) => m[0] > today);
}

/**
 * True only for an entry that is history: closed in its title, with nothing in
 * any of its lines that may still be open. `today` is `YYYY-MM-DD`.
 */
export function isClosedHandoffEntry(entry: string, today: string): boolean {
  const first = entry.split("\n")[0] ?? "";
  const title = /^- \*\*(.+?)\*\*/.exec(first)?.[1] ?? /^## (.+)$/.exec(first)?.[1] ?? "";
  return (
    CLOSED_TITLE_RE.test(title) &&
    !OPEN_MARKER_RE.test(entry) &&
    !hasUnfinishedCount(entry) &&
    !hasDateFrom(entry, today)
  );
}

const MACHINE_FIELD_RE = new RegExp(
  `^- \\*\\*(${HANDOFF_MACHINE_FIELD_LABELS.map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")}):\\*\\*`,
);

function isChunkStart(line: string): boolean {
  return /^- \*\*/.test(line) || /^## /.test(line);
}

function isFixedSectionHeading(line: string): boolean {
  return HANDOFF_FIXED_SECTION_HEADING_PREFIXES.some((p) => line.startsWith(p));
}

/**
 * Splits `lines` into a leading `preamble` (blank/prose lines before the
 * first bullet or heading -- never a prunable unit, always kept in place)
 * and the `chunks` that follow, each starting at a `- **`/`## ` line.
 */
function splitIntoChunks(lines: string[]): { preamble: string[]; chunks: Chunk[] } {
  const firstStart = lines.findIndex(isChunkStart);
  if (firstStart === -1) return { preamble: lines, chunks: [] };
  const preamble = lines.slice(0, firstStart);
  const chunks: Chunk[] = [];
  let current: string[] = [lines[firstStart] as string];
  for (const line of lines.slice(firstStart + 1)) {
    if (isChunkStart(line)) {
      chunks.push({ lines: current, isMachineField: MACHINE_FIELD_RE.test(current[0] ?? "") });
      current = [line];
    } else {
      current.push(line);
    }
  }
  chunks.push({ lines: current, isMachineField: MACHINE_FIELD_RE.test(current[0] ?? "") });
  return { preamble, chunks };
}

export interface PruneResult {
  ok: boolean;
  /** Present only when ok is false. */
  reason?: string;
  /** New HANDOFF.md content (only when ok is true). */
  text?: string;
  /** Entries to move to the archive, whole and in original order (only when ok is true). */
  archived?: string[];
  /** Count of narrative entries kept in place. */
  keptCount?: number;
  /** Of those, entries past `keep` that stay because they may still be open. */
  keptOpenCount?: number;
}

/**
 * Prune `text` (a HANDOFF.md body). The `keep` newest narrative entries stay;
 * an older one, or a newer one with a line over the limit, moves when
 * {@link isClosedHandoffEntry} holds. State fields and the trailing region stay
 * byte-identical. Without a fixed-section heading the trailing region starts at
 * the first `## ` heading, so only the bullets above it can move. A file with
 * no state field is not a HANDOFF this can read: refused, nothing changes.
 */
export function pruneHandoffText(
  text: string,
  keep: number,
  today: string = new Date().toISOString().slice(0, 10),
): PruneResult {
  if (!text.trim()) {
    return { ok: false, reason: "empty file" };
  }
  const lines = text.split("\n");
  const titleIdx = lines.findIndex((l) => /^# /.test(l));
  if (titleIdx === -1) {
    return { ok: false, reason: "no H1 title line found" };
  }

  let trailingIdx = lines.findIndex((l) => isFixedSectionHeading(l));
  if (trailingIdx === -1) trailingIdx = lines.findIndex((l) => /^## /.test(l));
  if (trailingIdx === -1) trailingIdx = lines.length;

  const { preamble, chunks } = splitIntoChunks(lines.slice(titleIdx + 1, trailingIdx));
  if (!chunks.some((c) => c.isMachineField)) {
    return { ok: false, reason: "no machine-field bullets found; refusing to prune" };
  }

  // A `## ` heading and the bullets under it are one story: if any part must
  // stay, all of it stays.
  const pinned = new Set<Chunk>();
  let section: Chunk[] = [];
  const closeSection = () => {
    if (section.some((c) => c.isMachineField || !isClosedHandoffEntry(c.lines.join("\n"), today))) {
      for (const c of section) pinned.add(c);
    }
  };
  let inSection = false;
  for (const chunk of chunks) {
    if (/^## /.test(chunk.lines[0] ?? "")) {
      closeSection();
      section = [];
      inSection = true;
    }
    if (inSection) section.push(chunk);
  }
  closeSection();

  const kept: Chunk[] = [];
  const archived: string[] = [];
  let seen = 0;
  let keptCount = 0;
  let keptOpenCount = 0;
  for (const chunk of chunks) {
    if (chunk.isMachineField) {
      kept.push(chunk);
      continue;
    }
    const recent = seen++ < keep;
    const overLong = chunk.lines.some((l) => l.length > HANDOFF_MAX_LINE_LENGTH);
    const entry = chunk.lines.join("\n");
    if (recent && !overLong) {
      kept.push(chunk);
      keptCount++;
    } else if (pinned.has(chunk) || !isClosedHandoffEntry(entry, today)) {
      kept.push(chunk);
      keptCount++;
      if (!recent) keptOpenCount++;
    } else {
      archived.push(entry);
    }
  }

  return {
    ok: true,
    text:
      archived.length === 0
        ? text
        : [
            ...lines.slice(0, titleIdx + 1),
            ...preamble,
            ...kept.flatMap((c) => c.lines),
            ...lines.slice(trailingIdx),
          ].join("\n"),
    archived,
    keptCount,
    keptOpenCount,
  };
}

/** Lines over the limit, with the field or entry they belong to. */
export function listOverLongLines(
  text: string,
): Array<{ line: number; length: number; field: string | null }> {
  const out: Array<{ line: number; length: number; field: string | null }> = [];
  let field: string | null = null;
  text.split("\n").forEach((line, i) => {
    if (isChunkStart(line)) field = MACHINE_FIELD_RE.exec(line)?.[1] ?? null;
    if (line.length > HANDOFF_MAX_LINE_LENGTH)
      out.push({ line: i + 1, length: line.length, field });
  });
  return out;
}

export interface HandoffSizeWarning {
  code: "file-over-limit" | "line-over-limit";
  message: string;
}

/**
 * Growth-contract advisory checks (bytes/lines/longest-line; no token
 * units), separate from `validateHandoffText`'s machine-field checks.
 */
export function checkHandoffGrowth(text: string): HandoffSizeWarning[] {
  if (!text.trim()) return [];
  const lines = text.split("\n");
  const warnings: HandoffSizeWarning[] = [];
  if (lines.length > HANDOFF_MAX_LINES) {
    warnings.push({
      code: "file-over-limit",
      message: `HANDOFF.md is ${lines.length} lines, over the ${HANDOFF_MAX_LINES}-line growth-contract limit. Run \`agent-kit handoff --prune\` to archive older closed entries.`,
    });
  }
  let firstOffendingLine = -1;
  let overCount = 0;
  lines.forEach((l, i) => {
    if (l.length > HANDOFF_MAX_LINE_LENGTH) {
      overCount++;
      if (firstOffendingLine === -1) firstOffendingLine = i + 1;
    }
  });
  if (overCount > 0) {
    warnings.push({
      code: "line-over-limit",
      message: `HANDOFF.md has ${overCount} line(s) over the ${HANDOFF_MAX_LINE_LENGTH}-char growth-contract limit (first at line ${firstOffendingLine}). Wrap long paragraphs; do not widen the limit.`,
    });
  }
  return warnings;
}
