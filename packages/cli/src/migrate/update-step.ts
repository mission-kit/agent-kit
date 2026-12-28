/**
 * The migration as a step of `update`. It runs only in a CLI whose kit folder is `.missionkit`;
 * a 6.x CLI answers `none` for every repository.
 */
import path from "node:path";
import { KIT_DIR, KIT_PATHS } from "../utils/kit-paths.js";
import { logger } from "../utils/logger.js";
import { exists } from "./git.js";
import { repositoryHolders } from "./holders.js";
import { mapNewPath, NEW_ROOT, OLD_ROOT } from "./mapping.js";
import { findMentions, type Mentions } from "./mentions.js";
import {
  JOURNAL_REL,
  MigrationError,
  type MigrationResult,
  migrateRepository,
  rollbackMigration,
} from "./migrate.js";
import { type MigrationPlan, planMigration } from "./plan.js";

const OLD_MANIFEST_REL = `${OLD_ROOT}/agent-kit.json`;

export type LayoutState =
  | { kind: "none" }
  /** The manifest to read before the move; `resume`: an earlier run stopped halfway. */
  | { kind: "pending"; manifestRel: string; resume: boolean }
  | { kind: "both" };

export async function layoutState(root: string): Promise<LayoutState> {
  if (KIT_DIR !== NEW_ROOT) return { kind: "none" };
  const [oldOne, newOne, journal] = await Promise.all(
    [OLD_MANIFEST_REL, KIT_PATHS.contract.manifest, JOURNAL_REL].map((rel) =>
      exists(path.join(root, rel)),
    ),
  );
  if (journal) {
    const manifestRel = oldOne ? OLD_MANIFEST_REL : KIT_PATHS.contract.manifest;
    return { kind: "pending", manifestRel, resume: true };
  }
  if (!oldOne) return { kind: "none" };
  return newOne
    ? { kind: "both" }
    : { kind: "pending", manifestRel: OLD_MANIFEST_REL, resume: false };
}

const PREVIEW_NAMES: Array<[string, readonly string[]]> = [
  ["plans", ["plans", "plansArchive", "plansAssets"]],
  ["memory", ["memory", "memoryIndex", "memoryDecisions", "memoryErrors"]],
  ["HANDOFF", ["handoff"]],
];

const list = (files: readonly string[]) =>
  files.length > 6
    ? `${files.slice(0, 6).join(", ")} and ${files.length - 6} more`
    : files.join(", ");

/** What stays for the user to change. */
export function formatMentions({ hooks, files }: Mentions): string[] {
  return [
    ...(hooks.length > 0
      ? [
          `Git hook to change by hand: ${list(hooks)}. It names ${OLD_ROOT}/, so its checks (the secret scan of the kit too) fail or are skipped until it names ${NEW_ROOT}/.`,
        ]
      : []),
    ...(files.length > 0
      ? [`Files that still name a path that moved, yours to change: ${list(files)}`]
      : []),
  ];
}

export function formatMigrationPreview(root: string, plan: MigrationPlan): string[] {
  const count = (keys: readonly string[]) =>
    plan.moves.filter((move) => keys.includes(move.key)).length;
  const named = PREVIEW_NAMES.map(([name, keys]) => `${count(keys)} ${name}`);
  const kit = plan.moves.filter((move) => move.group === "kit").length;
  const local = plan.moves.filter((move) => move.group === "local").length;
  const rest =
    plan.moves.length - kit - local - PREVIEW_NAMES.reduce((sum, [, keys]) => sum + count(keys), 0);
  return [
    `Mission Kit 7 keeps its files in ${NEW_ROOT}/. In ${root}:`,
    `  move      ${plan.moves.length} files from ${OLD_ROOT}/ to ${NEW_ROOT}/ (${named.join(", ")}, ${rest} other of the project, ${kit} of the kit, ${local} local state)`,
    `  change    kit paths in ${list(plan.pointers)}`,
    ...(plan.stays.length > 0 ? [`  stay      ${list(plan.stays)}`] : []),
    ...(plan.trackedLocal.length > 0
      ? [
          `  tracked   ${plan.trackedLocal.length} files go to ${NEW_ROOT}/local/, which Git ignores for new files; these stay tracked`,
        ]
      : []),
    `  copy      ${NEW_ROOT}/local/backups/ keeps every moved file except local state`,
  ];
}

export interface MigrateStepOptions {
  /** Install targets of the kit files (`managedPairs`). */
  kitTargets: readonly string[];
  /** Of those, the ones this `update` writes again: not protected by the project. */
  rewritten?: readonly string[];
  /** Asked after the preview; absent: go on. */
  confirm?: () => Promise<boolean>;
  holders?: (root: string) => Promise<string[]>;
}

/** Preview, ask, migrate. Null when the user said no; throws `MigrationError`. */
export async function migrateBeforeUpdate(
  root: string,
  state: Extract<LayoutState, { kind: "pending" }>,
  options: MigrateStepOptions,
): Promise<MigrationResult | { refused: string } | null> {
  const holders = await (options.holders ?? repositoryHolders)(root);
  if (holders.length > 0) {
    return {
      refused: [
        `The move to ${NEW_ROOT}/ waits until nobody else works in this repository:`,
        ...holders.map((holder) => `  - ${holder}`),
      ].join("\n"),
    };
  }
  const kitFiles = new Set(options.kitTargets.flatMap((target) => mapNewPath(target) ?? []));
  if (state.resume) {
    logger.info(`An earlier move to ${NEW_ROOT}/ stopped halfway. Finishing it.`);
  } else {
    const plan = await planMigration(root, kitFiles);
    if (plan.blockers.length === 0) {
      for (const line of formatMigrationPreview(root, plan)) console.log(line);
      if (options.confirm && !(await options.confirm())) return null;
    }
  }
  const result = await migrateRepository(root, { kitFiles });
  const mentions = await findMentions(root, result, options.rewritten);
  logger.success(
    `Moved ${result.moved.length} files to ${NEW_ROOT}/, each one checked. Copies: ${result.backup}/`,
  );
  if (result.late.length > 0) {
    logger.warn(
      `Written to ${OLD_ROOT}/ while the move was not finished, and still there: ${list(result.late)}`,
    );
  }
  for (const line of formatMentions(mentions)) logger.warn(line);
  logger.info("To go back to the 6.x layout: agent-kit update --undo-move");
  return result;
}

/** `update --undo-move`: true when the repository is on the 6.x layout again. */
export async function undoMove(
  root: string,
  holdersOf: (root: string) => Promise<string[]> = (dir) =>
    repositoryHolders(dir, { kitRoot: NEW_ROOT }),
): Promise<boolean> {
  const holders = await holdersOf(root);
  if (holders.length > 0) {
    logger.error("Not undone: somebody else works in this repository.");
    for (const holder of holders) console.error(`  - ${holder}`);
    return false;
  }
  try {
    const result = await rollbackMigration(root);
    if (!result) {
      logger.warn(`No move to ${NEW_ROOT}/ to undo here.`);
      return false;
    }
    logger.success(
      `Back in ${OLD_ROOT}/, with the plans, memory and HANDOFF as they are now. Copies: ${result.backup}/`,
    );
    if (result.replaced.length > 0) {
      logger.warn(
        `${result.replaced.length} files had a second version, kept in ${result.backup}/replaced/: ${list(result.replaced)}`,
      );
    }
    logger.info("This CLI is version 7 and moves the files again on update. Keep version 6 here.");
    return true;
  } catch (err) {
    if (!(err instanceof MigrationError)) throw err;
    logger.error(err.message);
    return false;
  }
}
