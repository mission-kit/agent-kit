/**
 * Mission Kit 7 keeps the kit in `.missionkit/`. A 6.x CLI knows only `.cursor/`: in a
 * repository on the 7 layout it would find no kit and write a second one beside it. The
 * commands that write kit files ask here first and stop (ADR
 * 2026-12-22_neutral-layout-missionkit-folder, point 4a).
 */
import path from "node:path";
import { fileExists } from "../utils/fs.js";
import { KIT_PATHS, NEXT_LAYOUT_MANIFEST_REL } from "../utils/kit-paths.js";

export const NEXT_LAYOUT_COMMAND = "npx missionkit@7 update";
export const NEXT_LAYOUT_MESSAGE = `This repository uses the Mission Kit 7 layout (${NEXT_LAYOUT_MANIFEST_REL}). Run: ${NEXT_LAYOUT_COMMAND}`;

/** Thrown before the first write, for callers that report errors by exception. */
export class NextLayoutError extends Error {
  constructor() {
    super(NEXT_LAYOUT_MESSAGE);
    this.name = "NextLayoutError";
  }
}

/** Whether `cwd` is in a repository on the 7 layout: its manifest there or above, up to `.git`. */
export async function usesNextLayout(cwd: string): Promise<boolean> {
  if (KIT_PATHS.contract.manifest === NEXT_LAYOUT_MANIFEST_REL) return false; // This CLI writes it.
  let dir = path.resolve(cwd);
  for (;;) {
    if (await fileExists(path.join(dir, NEXT_LAYOUT_MANIFEST_REL))) return true;
    const parent = path.dirname(dir);
    if (parent === dir || (await fileExists(path.join(dir, ".git")))) return false;
    dir = parent;
  }
}

/**
 * For a command about to write kit files: prints the message, sets exit code 1 and returns
 * true when `cwd` is on the 7 layout.
 */
export async function refuseNextLayout(cwd: string): Promise<boolean> {
  if (!(await usesNextLayout(cwd))) return false;
  console.error(NEXT_LAYOUT_MESSAGE);
  process.exitCode = 1;
  return true;
}
