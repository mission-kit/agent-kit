import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { DEFAULT_REGISTRY_URL } from "../registry/resolve.js";
import { fileExists } from "../utils/fs.js";
import { KIT_PATHS } from "../utils/kit-paths.js";

const execFileAsync = promisify(execFile);

export const STAGING_MERGE_ROUTE_HEADING = "## Staging merge route";
export const STAGING_MERGE_WORKFLOW_REL = ".github/workflows/staging-merge.yml";
const STAGING_ROUTINE_REL = "autogit/gitupdate.md";
const GUIDE_URL = `${DEFAULT_REGISTRY_URL}/blob/main/docs/server-side-staging-merge.md`;

/** What a person does to keep the agent merging, or to let the server merge. */
export const STAGING_MERGE_OPTIONS: readonly string[] = [
  `  keep the agent merging: a person writes the route under \`${STAGING_MERGE_ROUTE_HEADING}\` in \`${KIT_PATHS.contract.projectContext}\`; in Claude Code, also add your own \`permissions.allow\` rows after the update`,
  `  or let GitHub merge: ${GUIDE_URL}`,
];

/** Printed by `update` next to the merge allow rows it removes. */
export const STAGING_MERGE_REMOVED_LINES: readonly string[] = [
  "  effect: `/run-plan`, `/run-plan-all` and unattended runs now stop at each PR or MR into `staging` until a person merges it",
  ...STAGING_MERGE_OPTIONS,
];

/** The section is there and says something. */
function hasWrittenRoute(projectContext: string): boolean {
  const lines = projectContext.split(/\r?\n/);
  const start = lines.findIndex(
    (l) => l.trim().toLowerCase() === STAGING_MERGE_ROUTE_HEADING.toLowerCase(),
  );
  if (start === -1) return false;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^#{1,2}\s/.test(l));
  return (end === -1 ? rest : rest.slice(0, end)).some((l) => l.trim() !== "");
}

/**
 * True when `/git-staging` here ends at a person: the routine is installed, `origin/staging`
 * exists, and the repository has neither the server workflow nor a written route. Reads local
 * files and refs only, so a workflow that is present but not set up counts as the server route.
 */
export async function stagingMergeWaitsForPerson(rootDir: string): Promise<boolean> {
  const root = path.resolve(rootDir);
  if (!(await fileExists(path.join(root, STAGING_ROUTINE_REL)))) return false;
  if (await fileExists(path.join(root, STAGING_MERGE_WORKFLOW_REL))) return false;
  const context = await readFile(path.join(root, KIT_PATHS.contract.projectContext), "utf8").catch(
    () => "",
  );
  if (hasWrittenRoute(context)) return false;
  return execFileAsync("git", ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/staging"], {
    cwd: root,
    timeout: 3000,
  }).then(
    () => true,
    () => false,
  );
}

/** Lines for the doctor report; empty unless the staging merge waits for a person. */
export function stagingMergeRouteLines(waitsForPerson: boolean | undefined): string[] {
  if (!waitsForPerson) return [];
  return [
    "staging merge: a person merges each PR or MR into `staging` (no server workflow and no written route); `/run-plan`, `/run-plan-all` and unattended runs stop there",
    ...STAGING_MERGE_OPTIONS,
    "  keep it this way: write that under the same heading, and this note stops",
  ];
}
