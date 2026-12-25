/**
 * Applies the HANDOFF growth contract to the file (ADR
 * 2026-09-20_contract-read-budget-and-laziness, Amend 2026-12-24).
 * `pruneHandoffText` decides what may move; this module moves it so that no
 * failure loses text: the archive is written, read back and compared before
 * HANDOFF changes, and HANDOFF is replaced by rename, only if it is still the
 * file that was read. HANDOFF is often gitignored, so the archive is the only copy.
 */
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  listOverLongLines,
  type PruneResult,
  pruneHandoffText,
} from "../invariants/handoff-prune.js";
import { extractHandoffNamedPlans } from "../plan-index/plan-index.js";
import { ensurePathIgnored, gitAt } from "../utils/git-local-exclude.js";
import { HANDOFF_REL, KIT_PATHS } from "../utils/kit-paths.js";
import { readRunQueueState } from "./plan-state.js";
import { readDeferredGatesFromHandoff } from "./run-plan-all-orchestrator.js";

/** Default number of recent narrative entries a prune keeps in place. */
export const HANDOFF_PRUNE_DEFAULT_KEEP = 5;

export interface HandoffPruneIo {
  readFile(file: string): Promise<string>;
  /** Creates `file`; fails with EEXIST when it is there. */
  createFile(file: string, body: string): Promise<void>;
}

const defaultIo: HandoffPruneIo = {
  readFile: (file) => readFile(file, "utf8"),
  async createFile(file, body) {
    const handle = await open(file, "wx");
    try {
      await handle.writeFile(body, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
};

export type HandoffPruneOutcome =
  | { status: "missing" }
  | { status: "refused" | "failed"; reason: string }
  | { status: "nothing"; result: PruneResult }
  | { status: "pruned"; result: PruneResult; archiveRel: string };

export interface HandoffPruneOptions {
  keep: number;
  io?: Partial<HandoffPruneIo>;
}

function archiveStamp(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
}

/** What the queue, the plan index and the gates read from HANDOFF. */
function machineModel(text: string): string {
  return JSON.stringify([
    extractHandoffNamedPlans(text),
    readRunQueueState(text),
    readDeferredGatesFromHandoff(text),
  ]);
}

/** Create the archive under a name of its own: an existing one is never touched. */
async function createArchive(dir: string, body: string, io: HandoffPruneIo): Promise<string> {
  const base = `handoff-${archiveStamp(new Date())}`;
  for (let n = 1; ; n++) {
    const file = path.join(dir, `${base}${n === 1 ? "" : `-${n}`}.md`);
    try {
      await io.createFile(file, body);
      return file;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || n >= 100) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") await rm(file, { force: true });
        throw err;
      }
    }
  }
}

/** The caller holds the HANDOFF write lock. */
export async function pruneHandoffFile(
  root: string,
  options: HandoffPruneOptions,
): Promise<HandoffPruneOutcome> {
  const io = { ...defaultIo, ...options.io };
  let target: string;
  let original: string;
  try {
    // A linked HANDOFF keeps its link: the file behind it is replaced.
    target = await realpath(path.join(root, HANDOFF_REL));
    original = await io.readFile(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    return { status: "failed", reason: `cannot read ${HANDOFF_REL}: ${String(err)}` };
  }

  const result = pruneHandoffText(original, options.keep);
  if (!result.ok) return { status: "refused", reason: result.reason ?? "unreadable" };
  const archived = result.archived ?? [];
  const next = result.text ?? original;
  if (archived.length === 0) return { status: "nothing", result };
  if (machineModel(next) !== machineModel(original)) {
    return { status: "refused", reason: "a plan, queue or gate field would read differently" };
  }

  const archiveDir = path.join(root, KIT_PATHS.local.archive);
  const body = [
    `<!-- Pruned from ${HANDOFF_REL} at ${new Date().toISOString()} -->`,
    `<!-- ${archived.length} narrative ${archived.length === 1 ? "entry" : "entries"} archived, keep=${options.keep} -->`,
    "",
    `${archived.join("\n\n")}\n`,
  ].join("\n");
  let archive: string | null = null;
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    await mkdir(archiveDir, { recursive: true });
    // An ignored HANDOFF must not reach git through its archive.
    const git = gitAt(root);
    if ((await git(["check-ignore", "-q", "--", HANDOFF_REL])).code === 0) {
      await ensurePathIgnored(git, root, `${KIT_PATHS.local.archive}/`);
    }
    archive = await createArchive(archiveDir, body, io);
    if ((await io.readFile(archive)) !== body) {
      throw new Error("the archive does not read back as written");
    }
    await writeFile(tmp, next, { encoding: "utf8", mode: (await stat(target)).mode });
    if ((await io.readFile(target)) !== original) {
      throw new Error(`${HANDOFF_REL} changed while it was being pruned`);
    }
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    // HANDOFF still holds every entry, so this run's archive is only a duplicate.
    if (archive) await rm(archive, { force: true }).catch(() => {});
    return { status: "failed", reason: err instanceof Error ? err.message : String(err) };
  }
  return {
    status: "pruned",
    result,
    archiveRel: path.relative(root, archive).split(path.sep).join("/"),
  };
}

/** One line naming the state fields that are over the line limit, or null. */
export function describeOverLongLines(text: string): string | null {
  const lines = listOverLongLines(text);
  if (lines.length === 0) return null;
  const shown = lines
    .slice(0, 6)
    .map((l) => `L${l.line} ${l.field ?? "entry"} (${l.length} characters)`);
  const more = lines.length > shown.length ? `, and ${lines.length - shown.length} more` : "";
  return `Over the line limit and left whole: ${shown.join(", ")}${more}.`;
}
