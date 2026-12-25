import { HANDOFF_MAX_LINE_LENGTH } from "../invariants/handoff-prune.js";
import { HANDOFF_REL } from "../utils/kit-paths.js";

/**
 * The part of HANDOFF one `/run-plan-all` worker needs: the state fields it
 * writes or respects, and every row or entry that names its plan (the plan's
 * own outcome and gate, and another plan's row that depends on it). Each line
 * carries its number, so the worker can read or edit that range instead of the
 * whole file. Read-only and lossy by design: the footer says what is missing.
 */

/** Printed for every plan. `Gaps` and `Instruction` carry usage-limit stops. */
const STATE_FIELDS: ReadonlySet<string> = new Set([
  "plan",
  "last updated",
  "mode",
  "in progress",
  "blockers",
  "run queue",
  "queue cursor",
  "queue status",
  "ship auth",
  "gaps",
  "instruction for the next agent",
  "instruction for next agent",
]);

/** Lists with one row per plan: only the rows naming the plan are printed. */
const PLAN_LIST_FIELDS: ReadonlySet<string> = new Set([
  "backlog",
  "backlog plans",
  "parked plans",
  "queue outcomes",
  "queue outcomes anteriores",
]);

/** The orchestrator's own fields: a worker neither ships nor confirms a queue. */
const ORCHESTRATOR_FIELDS: ReadonlySet<string> = new Set(["ship runbook", "confirmed backlog"]);

/** Entries naming the plan, newest (topmost) first; one naming the to-do is always kept. */
export const HANDOFF_SLICE_MAX_ENTRIES = 3;

interface NumberedLine {
  n: number;
  text: string;
}

interface Block {
  /** Lower-case label of a `- **Label:**` bullet or `## Heading`, else null. */
  label: string | null;
  lines: NumberedLine[];
}

const FIELD_RE = /^- \*\*([^*:\n]+):\*\*/;
const HEADING_RE = /^## (.+?)\s*$/;

function splitBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const label = FIELD_RE.exec(line)?.[1] ?? HEADING_RE.exec(line)?.[1] ?? null;
    if (label !== null || /^- \*\*/.test(line) || blocks.length === 0) {
      blocks.push({ label: label?.trim().toLowerCase() ?? null, lines: [] });
    }
    if (line.trim()) blocks[blocks.length - 1]?.lines.push({ n: i + 1, text: line });
  });
  return blocks.filter((b) => b.lines.length > 0);
}

/** Rows under the first line of a block; deeper-indented lines belong to the row above. */
function splitRows(block: Block): NumberedLine[][] {
  const body = block.lines.slice(1);
  const indentOf = (l: NumberedLine) => l.text.search(/\S/);
  const indent = Math.min(...body.map(indentOf));
  const rows: NumberedLine[][] = [];
  for (const line of body) {
    if (rows.length === 0 || indentOf(line) <= indent) rows.push([line]);
    else rows[rows.length - 1]?.push(line);
  }
  return rows;
}

function nameMatcher(name: string): (text: string) => boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`);
  return (text) => re.test(text);
}

function render({ n, text }: NumberedLine): string {
  const over = text.length - HANDOFF_MAX_LINE_LENGTH;
  const shown =
    over > 0 ? `${text.slice(0, HANDOFF_MAX_LINE_LENGTH)} [cut: ${over} more characters]` : text;
  return `L${n}: ${shown}`;
}

export interface HandoffSliceOptions {
  /** Plan basename, with or without `.plan.md`. */
  plan: string;
  todoId?: string;
}

export function buildHandoffSlice(handoff: string, options: HandoffSliceOptions): string {
  const plan = options.plan.replace(/\.plan\.md$/, "");
  const namesPlan = nameMatcher(plan);
  const namesTodo = options.todoId ? nameMatcher(options.todoId) : () => false;
  const linesOf = (lines: NumberedLine[]) => lines.map((l) => l.text).join("\n");

  const state: NumberedLine[] = [];
  const planRows: NumberedLine[] = [];
  const entries: NumberedLine[] = [];
  let entryCount = 0;
  let omittedRows = 0;
  let omittedEntries = 0;
  const omittedFields: string[] = [];

  for (const block of splitBlocks(handoff)) {
    const label = block.label ?? "";
    const first = block.lines[0] as NumberedLine;
    if (/^# /.test(first.text)) continue;
    if (STATE_FIELDS.has(label)) {
      state.push(...block.lines);
      continue;
    }
    if (ORCHESTRATOR_FIELDS.has(label)) {
      omittedFields.push(FIELD_RE.exec(first.text)?.[1] ?? label);
      continue;
    }
    const rows = block.lines.length > 1 ? splitRows(block) : [];
    const matching = rows.filter((row) => namesPlan(linesOf(row)));
    if (PLAN_LIST_FIELDS.has(label)) {
      // A value on the field's own line (`none`, or an inline list) stays with it.
      if (matching.length > 0 || namesPlan(first.text)) planRows.push(first, ...matching.flat());
      omittedRows += rows.length - matching.length;
      continue;
    }
    const whole = namesPlan(first.text);
    if (!whole && matching.length === 0) {
      omittedEntries += 1;
      continue;
    }
    if (entryCount >= HANDOFF_SLICE_MAX_ENTRIES && !namesTodo(linesOf(block.lines))) {
      omittedEntries += 1;
      continue;
    }
    entryCount += 1;
    entries.push(...(whole ? block.lines : [first, ...matching.flat()]));
  }

  const section = (title: string, lines: NumberedLine[]) => [
    title,
    ...(lines.length > 0 ? lines.map(render) : ["(none)"]),
    "",
  ];
  const omitted = [
    `${omittedRows} row(s) of other plans`,
    `${omittedEntries} other entries`,
    ...omittedFields,
  ];
  return [
    `HANDOFF slice for ${plan}.plan.md (L<n> = line in ${HANDOFF_REL})`,
    "",
    ...section("State:", state),
    ...section("Rows naming this plan:", planRows),
    ...section("Entries naming this plan:", entries),
    `Left out: ${omitted.join(", ")}. Need one? Search ${HANDOFF_REL} and read that line range, not the whole file.`,
    "",
  ].join("\n");
}
