import { readFile } from "node:fs/promises";
import path from "node:path";
import { defineCommand } from "citty";
import {
  extractHandoffNamedPlans,
  formatPlanIndexLines,
  HANDOFF_REL,
  writePlanIndex,
} from "../plan-index/plan-index.js";
import {
  findUnnamedInProgressPlans,
  queueCursorWinsMessage,
  unnamedInProgressMessage,
} from "../plan-loop/plan-state.js";

/** Plan-field drift (ADR 2026-12-19 worker inheritance point 5), one stderr line each. */
export async function planFieldDriftWarnings(root: string): Promise<string[]> {
  const handoff = await readFile(path.join(root, HANDOFF_REL), "utf8").catch(() => "");
  if (!handoff) return [];
  const active = extractHandoffNamedPlans(handoff).active;
  const lines = (await findUnnamedInProgressPlans(root, handoff)).map((file) =>
    unnamedInProgressMessage(file, active),
  );
  const cursorWins = queueCursorWinsMessage(handoff);
  if (cursorWins) lines.push(cursorWins);
  return lines.map((line) => `warning: ${line}`);
}

export const planIndexCommand = defineCommand({
  meta: {
    name: "plan-index",
    description: "Write pending-only plan index from HANDOFF-named plans (no directory glob).",
  },
  args: {
    cwd: {
      type: "string",
      default: process.cwd(),
    },
    json: {
      type: "boolean",
      default: false,
      description: "Print the index JSON after writing",
    },
  },
  async run({ args }) {
    const root = path.resolve(args.cwd);
    const index = await writePlanIndex(root);
    for (const line of await planFieldDriftWarnings(root)) process.stderr.write(`${line}\n`);
    if (args.json) {
      console.log(JSON.stringify(index, null, 2));
      return;
    }
    const lines = formatPlanIndexLines(index);
    if (lines.length === 0) {
      console.log("No pending plans in the HANDOFF-named set.");
      return;
    }
    for (const line of lines) console.log(line);
  },
});
