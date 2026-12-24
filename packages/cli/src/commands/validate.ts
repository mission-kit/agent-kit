import { readFile } from "node:fs/promises";
import path from "node:path";
import { defineCommand } from "citty";
import { readStdinJson } from "../hooks/read-stdin-json.js";
import { checkHandoffGrowth } from "../invariants/handoff-prune.js";
import { validateHandoffText } from "../invariants/handoff-schema.js";
import { validatePlanFrontmatterText } from "../invariants/plan-schema.js";
import { extractHandoffNamedPlans } from "../plan-index/plan-index.js";
import {
  findUnnamedInProgressPlans,
  queueCursorWinsMessage,
  unnamedInProgressMessage,
} from "../plan-loop/plan-state.js";
import { KIT_PATHS } from "../utils/kit-paths.js";

const DRIFT_CITE = `agent-kit validate handoff (see ${KIT_PATHS.kit.templates}/handoff.md)`;

/** Text-only Plan-field drift: the cursor of an unfinished, not stopped queue wins over the Plan field. */
function queueCursorWarnings(content: string) {
  const message = queueCursorWinsMessage(content);
  return message ? [{ code: "queue-cursor-wins-plan-field", message, cite: DRIFT_CITE }] : [];
}

async function resolveEditedPath(
  cwd: string,
  explicit?: string,
): Promise<{ filePath: string; content: string } | null> {
  if (explicit) {
    const filePath = path.resolve(cwd, explicit);
    try {
      return { filePath, content: await readFile(filePath, "utf8") };
    } catch {
      return null;
    }
  }
  const payload = await readStdinJson<{
    file_path?: string;
    path?: string;
    file?: string;
  }>();
  const rel =
    (typeof payload.file_path === "string" && payload.file_path) ||
    (typeof payload.path === "string" && payload.path) ||
    (typeof payload.file === "string" && payload.file) ||
    "";
  if (!rel) return null;
  const filePath = path.isAbsolute(rel) ? rel : path.resolve(cwd, rel);
  try {
    return { filePath, content: await readFile(filePath, "utf8") };
  } catch {
    return null;
  }
}

export function isHandoffPath(filePath: string): boolean {
  return filePath.replace(/\\/g, "/").endsWith(KIT_PATHS.contract.handoff);
}

export function isPlanPath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/");
  return norm.includes(`/${KIT_PATHS.contract.plans}/`) && norm.endsWith(".plan.md");
}

export const validateCommand = defineCommand({
  meta: {
    name: "validate",
    description: "Advisory validators for HANDOFF / plan frontmatter (hook adapter).",
  },
  subCommands: {
    handoff: defineCommand({
      meta: { name: "handoff", description: "Validate HANDOFF machine fields" },
      args: {
        cwd: { type: "string", default: process.cwd() },
        file: { type: "string", description: "Path to HANDOFF.md" },
        json: { type: "boolean", default: true },
      },
      async run({ args }) {
        const cwd = typeof args.cwd === "string" ? args.cwd : process.cwd();
        const fileArg = typeof args.file === "string" ? args.file : undefined;
        const filePath = fileArg
          ? path.resolve(cwd, fileArg)
          : path.join(path.resolve(cwd), KIT_PATHS.contract.handoff);
        let content = "";
        try {
          content = await readFile(filePath, "utf8");
        } catch {
          console.log(JSON.stringify({ ok: true, warnings: [], note: "file missing" }));
          return;
        }
        const active = extractHandoffNamedPlans(content).active;
        const unnamed = await findUnnamedInProgressPlans(path.resolve(cwd), content);
        const warnings = [
          ...validateHandoffText(content),
          ...checkHandoffGrowth(content).map((w) => ({
            ...w,
            cite: `agent-kit handoff --prune (see ${KIT_PATHS.kit.templates}/handoff.md)`,
          })),
          ...queueCursorWarnings(content),
          ...unnamed.map((file) => ({
            code: "in-progress-plan-not-named",
            message: unnamedInProgressMessage(file, active),
            cite: DRIFT_CITE,
          })),
        ];
        console.log(JSON.stringify({ ok: warnings.length === 0, warnings }));
      },
    }),
    plan: defineCommand({
      meta: { name: "plan", description: "Validate plan frontmatter" },
      args: {
        cwd: { type: "string", default: process.cwd() },
        file: { type: "string", description: "Path to *.plan.md" },
        json: { type: "boolean", default: true },
      },
      async run({ args }) {
        const cwd = typeof args.cwd === "string" ? args.cwd : process.cwd();
        const fileArg = typeof args.file === "string" ? args.file : undefined;
        if (!fileArg) {
          console.log(JSON.stringify({ ok: false, warnings: [{ message: "file required" }] }));
          process.exitCode = 2;
          return;
        }
        const filePath = path.resolve(cwd, fileArg);
        let content = "";
        try {
          content = await readFile(filePath, "utf8");
        } catch {
          console.log(JSON.stringify({ ok: true, warnings: [], note: "file missing" }));
          return;
        }
        const warnings = validatePlanFrontmatterText(content);
        console.log(JSON.stringify({ ok: warnings.length === 0, warnings }));
      },
    }),
    "after-edit": defineCommand({
      meta: {
        name: "after-edit",
        description: "Advisory afterFileEdit: annotate HANDOFF/plan issues (never block)",
      },
      args: {
        cwd: { type: "string", default: process.cwd() },
      },
      async run({ args }) {
        const cwd = typeof args.cwd === "string" ? args.cwd : process.cwd();
        const resolved = await resolveEditedPath(path.resolve(cwd));
        if (!resolved) {
          console.log(JSON.stringify({}));
          return;
        }
        const { filePath, content } = resolved;
        if (isHandoffPath(filePath)) {
          const warnings = [
            ...validateHandoffText(content).map((w) => w.message),
            ...checkHandoffGrowth(content).map((w) => w.message),
            ...queueCursorWarnings(content).map((w) => w.message),
          ];
          if (!warnings.length) {
            console.log(JSON.stringify({}));
            return;
          }
          const msg = warnings.join(" ");
          console.log(
            JSON.stringify({
              user_message: msg,
              agent_message: `${msg} Cite: agent-kit validate handoff.`,
            }),
          );
          return;
        }
        if (isPlanPath(filePath)) {
          const warnings = validatePlanFrontmatterText(content);
          if (!warnings.length) {
            console.log(JSON.stringify({}));
            return;
          }
          const msg = warnings.map((w) => w.message).join(" ");
          console.log(
            JSON.stringify({
              user_message: msg,
              agent_message: `${msg} Cite: agent-kit validate plan.`,
            }),
          );
          return;
        }
        console.log(JSON.stringify({}));
      },
    }),
  },
});
