import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { defineCommand } from "citty";
import { cliCommand } from "../lifecycle/npx-run.js";
import { npxPinned, pathCliStatus } from "../lifecycle/path-cli.js";
import { resolveProtectedGlobs } from "../lifecycle/protected.js";
import { KIT_VERSION } from "../lifecycle/version.js";
import { loadAgentKitManifest, MANIFEST_RELATIVE_PATH } from "../manifest/index.js";
import { assessEnvironment } from "../readiness/env-checks.js";
import { createReadinessReport } from "../scanner/readiness.js";
import { runScanner } from "../scanner/scan.js";
import {
  detectWorkspaceParent,
  workspaceParentAdvisoryLines,
} from "../scanner/workspace-parent.js";
import type { DetectionEvidence, RepositoryProfile } from "../types.js";
import { readJson } from "../utils/fs.js";
import { KIT_PATHS } from "../utils/kit-paths.js";
import { logger } from "../utils/logger.js";

interface ProfileStatus {
  origin: "readiness-scanner" | "legacy-wizard" | "none";
  evidence: DetectionEvidence[];
  profile: RepositoryProfile | Record<string, unknown> | null;
}

function profileStatus(profile: RepositoryProfile | Record<string, unknown> | null): ProfileStatus {
  if (!profile) return { origin: "none", evidence: [], profile: null };
  if ("detection" in profile && profile.detection && typeof profile.detection === "object") {
    const detection = profile.detection as RepositoryProfile["detection"];
    return {
      origin: "readiness-scanner",
      evidence: detection.providerEvidence ?? [],
      profile,
    };
  }
  return { origin: "legacy-wizard", evidence: [], profile };
}

/**
 * Core skills on disk: directories under `.cursor/skills/core/` holding a `SKILL.md`,
 * and every file there (the install summary counts files). Missing tree: zeros.
 */
export async function countCoreSkills(rootDir: string): Promise<{ skills: number; files: number }> {
  const core = path.join(rootDir, KIT_PATHS.kit.skillsCore);
  let entries: Dirent[];
  try {
    entries = await readdir(core, { recursive: true, withFileTypes: true });
  } catch {
    return { skills: 0, files: 0 };
  }
  const files = entries.filter((e) => e.isFile());
  return { skills: files.filter((e) => e.name === "SKILL.md").length, files: files.length };
}

/**
 * `status` skills line: core skills from disk, pack skills from the manifest. The old
 * line counted the manifest only and read "0 listed" right after install wrote the
 * core skills (public issue #172).
 */
export function formatSkillCounts(
  core: { skills: number; files: number },
  packSkills: readonly string[],
): string {
  return `${core.skills} core (${core.files} files), ${packSkills.length} pack`;
}

export const statusCommand = defineCommand({
  meta: {
    name: "status",
    description: "Show installed kit version, manifest, and optional profile.",
  },
  args: {
    cwd: {
      type: "string",
      default: process.cwd(),
    },
    json: {
      type: "boolean",
      description: "Print raw JSON for manifest and profile",
      default: false,
    },
  },
  async run({ args }) {
    const rootDir = path.resolve(args.cwd);
    const workspaceParent = await detectWorkspaceParent(rootDir);
    if (workspaceParent && !args.json) {
      for (const line of workspaceParentAdvisoryLines(rootDir, workspaceParent, "status")) {
        console.log(line);
      }
      return;
    }
    const [manifest, rawProfile, scan, env] = await Promise.all([
      loadAgentKitManifest(rootDir, args.json ? {} : { onWarning: logger.warn }),
      readJson<RepositoryProfile | Record<string, unknown>>(
        path.join(rootDir, KIT_PATHS.contract.profile),
      ),
      runScanner(rootDir),
      assessEnvironment(),
    ]);
    const readiness = createReadinessReport(scan, { generatorVersion: KIT_VERSION });
    const profile = profileStatus(rawProfile);
    const nextAction = readiness.pendingActions[0];

    if (args.json) {
      console.log(
        JSON.stringify(
          {
            runtimeVersion: KIT_VERSION,
            manifest: manifest ?? null,
            readiness,
            pendingActions: readiness.pendingActions,
            profile,
            ...(workspaceParent ? { workspaceParent } : {}),
          },
          null,
          2,
        ),
      );
      return;
    }

    if (!manifest) {
      logger.warn(`No ${MANIFEST_RELATIVE_PATH}: run ${cliCommand("install")}.`);
    } else {
      const protectedGlobs = resolveProtectedGlobs(manifest);
      console.log("Agent Kit status");
      console.log(`  runtime:    ${KIT_VERSION}`);
      console.log(`  installed:  ${manifest.version}`);
      console.log(`  profile:    ${manifest.profile ?? "(none)"}`);
      console.log(`  packs:      ${(manifest.packs ?? []).join(", ") || "(none)"}`);
      console.log(
        `  skills:     ${formatSkillCounts(await countCoreSkills(rootDir), manifest.skills ?? [])}`,
      );
      console.log(`  protected:  ${protectedGlobs.length} glob(s) (L3 safe on update)`);
      console.log(
        `  registry:   ${manifest.registry?.url ?? "(default)"} @ ${manifest.registry?.ref ?? "(default)"}`,
      );
      if (manifest.installedAt) console.log(`  installed at: ${manifest.installedAt}`);
      if (manifest.version !== KIT_VERSION) {
        console.log(
          `  overlay:    this CLI is v${KIT_VERSION}; apply with the same binary, not a stale PATH hit:`,
        );
        console.log(`              ${npxPinned(KIT_VERSION, "update")}`);
      }
      const pathStatus = pathCliStatus(env, KIT_VERSION);
      if (pathStatus === "behind" || pathStatus === "unknown") {
        console.log(`  PATH bin:   v${env.binVersion ?? "unknown"} at ${env.binPath}`);
        console.log("              bare `agent-kit update` will re-stamp that older version");
      }
    }

    console.log("Repository readiness");
    console.log(
      `  ready: ${readiness.summary.ready}, choices: ${readiness.summary.needs_choice}, manual: ${readiness.summary.manual}, blocked: ${readiness.summary.blocked}`,
    );
    console.log(`  pending: ${readiness.pendingActions.length}`);
    console.log(`  profile origin: ${profile.origin}`);
    console.log(
      `  profile evidence: ${profile.evidence.map((item) => item.value).join(", ") || "(none)"}`,
    );
    console.log(
      nextAction
        ? `Next: ${nextAction.recommendation}`
        : "Next: repository readiness checks are complete",
    );
  },
});
