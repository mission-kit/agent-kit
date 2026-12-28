import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Harness } from "../harness/types.js";
import { type ApplyStats, emptyStats, mergeStats } from "../lifecycle/apply.js";
import type { AgentKitManifest } from "../manifest/types.js";
import { allPacks, allSkills } from "../registry/client.js";
import {
  installPack,
  installSkill,
  loadPackManifest,
  packMemberFileTargets,
  skillFileTargets,
  skillTargetDir,
} from "../registry/install.js";
import type { RegistryIndex } from "../registry/types.js";
import { detectIde } from "../scanner/detect-ide.js";
import { REPOSITORY_PROFILE_REL } from "../scanner/paths.js";
import type {
  DetectionEvidence,
  GitDetection,
  ProjectProfile,
  ReadinessReport,
  RepositoryProfile,
  RepositoryPurpose,
} from "../types.js";
import { ensureDir, fileExists, writeJson } from "../utils/fs.js";
import { KIT_PATHS } from "../utils/kit-paths.js";
import {
  AGENT_KIT_COMMAND_REL,
  CLAUDE_MD_REL,
  generateClaudeKitLoadArtifacts,
} from "./claude-kit-load.js";
import { generateVSCodeArtifacts } from "./vscode.js";

export const PERSONALIZATION_CONTRACT_VERSION = 1 as const;

export type PersonalizationStatus =
  "applied" | "skipped-customized" | "recommended-confirmation" | "unavailable";

export type PersonalizationKind = "command" | "pack" | "skill" | "agent" | "file";

export interface PersonalizationItem {
  kind: PersonalizationKind;
  id: string;
  status: PersonalizationStatus;
  evidence: DetectionEvidence[];
  path?: string;
}

export interface PersonalizationResult {
  contractVersion: typeof PERSONALIZATION_CONTRACT_VERSION;
  generatorVersion: string;
  repositoryFingerprint: string;
  items: PersonalizationItem[];
  protectedPaths: string[];
  /**
   * Set only when the Claude Code harness was written and an existing
   * `.claude/settings.json` could not be parsed: never silently skipped,
   * the caller (install epilogue) must print this so the operator can add
   * the SessionStart hook by hand.
   */
  claudeSessionStartInstructions?: string;
}

const CONTEXT_PATH = KIT_PATHS.contract.projectContext;
const AGENTS_PATH = "AGENTS.md";

/** Files `install` creates once for every repository and lists as protected. */
export const GENERATED_FILES = [CONTEXT_PATH, AGENTS_PATH, CLAUDE_MD_REL, AGENT_KIT_COMMAND_REL];
const RESULT_PATH = KIT_PATHS.contract.personalization;

function uniqueEvidence(evidence: DetectionEvidence[]): DetectionEvidence[] {
  const seen = new Set<string>();
  return evidence.filter((item) => {
    const key = `${item.source}:${item.value}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function purposeEvidence(profile: RepositoryProfile): DetectionEvidence[] {
  if (profile.purpose.confidence === "low") return [];
  return profile.purpose.evidence;
}

function contextEvidence(profile: RepositoryProfile, pattern: RegExp): DetectionEvidence[] {
  return profile.context.sources.filter((item) => pattern.test(item.value));
}

function readinessEvidence(report: ReadinessReport, checkId: string): DetectionEvidence[] {
  return report.pillars
    .flatMap((pillar) => pillar.checks)
    .filter((check) => check.id === checkId)
    .flatMap((check) => check.evidence);
}

function hasPurpose(profile: RepositoryProfile, purposes: RepositoryPurpose[]): boolean {
  return purposes.some(
    (purpose) => profile.purpose.value === purpose || profile.purpose.categories.includes(purpose),
  );
}

function candidate(
  kind: PersonalizationKind,
  id: string,
  evidence: DetectionEvidence[],
  status: PersonalizationStatus,
): PersonalizationItem | null {
  const verified = uniqueEvidence(evidence);
  return verified.length > 0 ? { kind, id, status, evidence: verified } : null;
}

function componentAvailable(index: RegistryIndex, item: PersonalizationItem): boolean {
  if (item.kind === "skill") return allSkills(index).some((entry) => entry.id === item.id);
  if (item.kind === "pack") return allPacks(index).some((entry) => entry.id === item.id);
  if (item.kind === "agent" || item.kind === "command") {
    return (index.artifacts ?? []).some(
      (entry) => entry.kind === item.kind && entry.id === item.id,
    );
  }
  return true;
}

export function buildPersonalizationPlan(
  profile: RepositoryProfile,
  report: ReadinessReport,
  registry: RegistryIndex,
): PersonalizationItem[] {
  const items: Array<PersonalizationItem | null> = [];
  const purpose = purposeEvidence(profile);
  const packageEvidence = profile.stack.packageManagerEvidence ?? [];
  const n8nEvidence = [
    ...contextEvidence(profile, /(^|[/.-])n8n([/.-]|$)/i),
    ...purpose.filter((item) => /n8n/i.test(item.value)),
  ];
  const sqlEvidence = [
    ...contextEvidence(profile, /(^|[/.-])(sql|schema|migration)([/.-]|$)/i),
    ...purpose.filter((item) => /\bsql\b/i.test(item.value)),
  ];
  const promptEvidence = contextEvidence(profile, /(^|[/.-])prompts?([/.-]|$)/i);
  const ciEvidence = profile.infra.ciFiles.map((value) => ({ source: "file", value }) as const);
  const infraEvidence = [
    ...ciEvidence,
    ...profile.infra.infrastructureFiles.map((value) => ({ source: "file", value }) as const),
    ...profile.infra.deploymentFiles.map((value) => ({ source: "file", value }) as const),
  ];

  if (hasPurpose(profile, ["documentation", "knowledge"])) {
    items.push(candidate("skill", "docs-repo", purpose, "applied"));
  }
  if (profile.stack.language.toLowerCase() === "node" && packageEvidence.length > 0) {
    items.push(candidate("skill", "cursor-skills-node", packageEvidence, "applied"));
  }
  if (n8nEvidence.length > 0) {
    items.push(candidate("skill", "n8n-workflows", n8nEvidence, "applied"));
  } else if (hasPurpose(profile, ["automation"])) {
    items.push(candidate("skill", "n8n-workflows", purpose, "recommended-confirmation"));
  }
  if (sqlEvidence.length > 0) {
    items.push(candidate("skill", "sql-postgres", sqlEvidence, "applied"));
  } else if (profile.services.database?.toLowerCase().includes("postgres")) {
    items.push(
      candidate(
        "skill",
        "sql-postgres",
        [{ source: "configuration", value: `database:${profile.services.database}` }],
        "recommended-confirmation",
      ),
    );
  }
  if (promptEvidence.length > 0) {
    items.push(candidate("skill", "prompts-markdown", promptEvidence, "applied"));
  }
  if (infraEvidence.length > 0) {
    items.push(candidate("pack", "devops", infraEvidence, "applied"));
  }
  if (profile.stack.testCommands.length > 0 && packageEvidence.length > 0) {
    items.push(candidate("pack", "quality", packageEvidence, "applied"));
    items.push(candidate("agent", "test-suites", packageEvidence, "applied"));
  }

  const pmTools = (profile.services.projectManagement ?? []).filter((tool) => tool !== "none");
  if (pmTools.length > 0) {
    items.push(
      candidate(
        "pack",
        "project-management",
        pmTools.map((tool) => ({ source: "configuration", value: `projectManagement:${tool}` })),
        "recommended-confirmation",
      ),
    );
  }

  const safetyEvidence = readinessEvidence(report, "safety.secrets").filter((item) =>
    item.value.startsWith("tracked:"),
  );
  if (safetyEvidence.length > 0) {
    items.push(candidate("pack", "cybersec", safetyEvidence, "recommended-confirmation"));
  }
  items.push(
    candidate(
      "command",
      "start-project",
      readinessEvidence(report, "agent-kit.context"),
      "applied",
    ),
  );

  const availableItems = items.filter((item): item is PersonalizationItem => item !== null);
  return availableItems
    .map((item) =>
      componentAvailable(registry, item) ? item : { ...item, status: "unavailable" as const },
    )
    .sort((left, right) => `${left.kind}:${left.id}`.localeCompare(`${right.kind}:${right.id}`));
}

const INSTALLED_SKILL_STATUSES = new Set<PersonalizationStatus>(["applied", "skipped-customized"]);

export function installedSkillItems(
  items: PersonalizationItem[],
  installedIds: Iterable<string> = [],
): PersonalizationItem[] {
  const rows: PersonalizationItem[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (item.kind !== "skill" || !INSTALLED_SKILL_STATUSES.has(item.status)) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    rows.push(item);
  }
  for (const id of installedIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    rows.push({
      kind: "skill",
      id,
      status: "applied",
      evidence: [
        { source: "configuration", value: `${KIT_PATHS.contract.manifest} skills[]:${id}` },
      ],
    });
  }
  return rows.sort((left, right) => left.id.localeCompare(right.id));
}

function relevantSkillTableRows(skills: PersonalizationItem[]): string[] {
  if (skills.length === 0) {
    return ["| (none yet) | No installed or project-owned skills detected | — |"];
  }
  return skills.map((skill) => {
    const label = skill.path ?? skill.id;
    const role =
      skill.status === "skipped-customized"
        ? "Already present (customized)"
        : "Installed by personalization";
    const evidence = skill.path ?? skill.evidence[0]?.value ?? "personalization";
    return `| ${label} | ${role} | ${evidence} |`;
  });
}

export function renderProjectContext(
  profile: RepositoryProfile,
  skillItems: PersonalizationItem[] = [],
): string {
  const sections: string[] = ["# Project Context", "", "Verified repository facts:"];
  const purpose = purposeEvidence(profile);
  if (purpose.length > 0 && profile.purpose.value !== "unknown") {
    sections.push(`- Purpose: ${profile.purpose.value}.`);
  }
  const { stack } = profile;
  if (stack.language !== "unknown") sections.push(`- Runtime family: ${stack.language}.`);
  if (stack.packageManager) sections.push(`- Package manager: ${stack.packageManager}.`);
  if (stack.members?.length) {
    const members = stack.members.map((member) => `\`${member.path}\` (${member.language})`);
    sections.push(`- Members: ${members.join(", ")}.`);
  }
  const commands = (list: string[]) => list.map((command) => `\`${command}\``).join(", ");
  if (stack.testCommands.length > 0) sections.push(`- Test: ${commands(stack.testCommands)}.`);
  if (stack.validationCommands.length > 0) {
    sections.push(`- Checks: ${commands(stack.validationCommands)}.`);
  }
  if (profile.git.provider && (profile.git.providerEvidence?.length ?? 0) > 0) {
    sections.push(`- Git provider: ${profile.git.provider}.`);
  }
  if (profile.infra.ci !== "none" && profile.infra.ciFiles.length > 0) {
    sections.push(`- CI: ${profile.infra.ci}.`);
  }
  sections.push(
    "",
    "## Relevant skills",
    "",
    `Installed and project-owned skills for this repository. Prefer \`${KIT_PATHS.contract.manifest}\` \`skills[]\` as the install index; project-only domain skills may live under \`${KIT_PATHS.kit.skillsDomain}/\`.`,
    "",
    "| Skill / path | Role | Evidence |",
    "|--------------|------|----------|",
    ...relevantSkillTableRows(installedSkillItems(skillItems)),
  );
  if (profile.context.sources.length > 0) {
    sections.push("", "## Sources", ...profile.context.sources.map((item) => `- ${item.value}`));
  }
  return `${sections.join("\n")}\n`;
}

async function createOwnedFile(
  rootDir: string,
  relativePath: string,
  content: string,
  evidence: DetectionEvidence[],
): Promise<PersonalizationItem> {
  const target = path.join(rootDir, relativePath);
  if (await fileExists(target)) {
    return {
      kind: "file",
      id: relativePath,
      path: relativePath,
      status: "skipped-customized",
      evidence,
    };
  }
  await ensureDir(path.dirname(target));
  await writeFile(target, content, "utf8");
  return {
    kind: "file",
    id: relativePath,
    path: relativePath,
    status: "applied",
    evidence,
  };
}

type FilePair = { sourceRel: string; targetRel: string };

async function packFiles(registryRoot: string, packId: string): Promise<FilePair[]> {
  const manifest = await loadPackManifest(registryRoot, packId);
  const files: FilePair[] = [];
  for (const member of manifest.members) {
    files.push(...(await packMemberFileTargets(registryRoot, member)));
  }
  return files;
}

/**
 * Targets that are there with other content than the kit ships. A file equal to its source is
 * the kit's own, from an earlier install: protecting it would keep it from every later update.
 */
export async function customizedTargets(
  registryRoot: string,
  projectRoot: string,
  files: readonly FilePair[],
): Promise<string[]> {
  const checks = await Promise.all(
    files.map(async ({ sourceRel, targetRel }) => {
      if (!(await fileExists(path.join(projectRoot, targetRel)))) return null;
      const [local, source] = await Promise.all(
        [path.join(projectRoot, targetRel), path.join(registryRoot, sourceRel)].map((file) =>
          readFile(file).catch(() => null),
        ),
      );
      return local && source?.equals(local) ? null : targetRel;
    }),
  );
  return checks.filter((target): target is string => target !== null);
}

/** A pack or skill that personalization adds by itself, with the files it brings. */
export interface AutomaticAddition {
  kind: "pack" | "skill";
  id: string;
  /** What in the repository asked for it. */
  because: string;
  targets: string[];
}

/** What `applyPersonalization` will add to `manifest`, for the preview. Read-only. */
export async function automaticAdditions(input: {
  registryRoot: string;
  registry: RegistryIndex;
  profile: RepositoryProfile;
  report: ReadinessReport;
  manifest: Pick<AgentKitManifest, "packs" | "skills">;
}): Promise<AutomaticAddition[]> {
  const additions: AutomaticAddition[] = [];
  for (const item of buildPersonalizationPlan(input.profile, input.report, input.registry)) {
    if (item.status !== "applied") continue;
    const because = item.evidence[0]?.value ?? "";
    if (item.kind === "pack" && !input.manifest.packs?.includes(item.id)) {
      const files = await packFiles(input.registryRoot, item.id);
      additions.push({
        kind: "pack",
        id: item.id,
        because,
        targets: files.map((f) => f.targetRel),
      });
    }
    const skill =
      item.kind === "skill" && !input.manifest.skills?.includes(item.id)
        ? allSkills(input.registry).find((entry) => entry.id === item.id)
        : undefined;
    if (skill) {
      const files = await skillFileTargets(input.registryRoot, skill.path, skill.id);
      additions.push({
        kind: "skill",
        id: item.id,
        because,
        targets: files.map((f) => f.targetRel),
      });
    }
  }
  return additions;
}

export async function applyPersonalization(input: {
  rootDir: string;
  registryRoot: string;
  profile: RepositoryProfile;
  report: ReadinessReport;
  registry: RegistryIndex;
  manifest: AgentKitManifest;
  generatorVersion: string;
  /**
   * Harnesses to write (`harness/registry.ts`); none by default. The install command
   * selects them from detection, `--<harness>` or `--no-<harness>`.
   */
  harnesses?: readonly Harness[];
  /** True when the hooks find a CLI to run (`buildHookCliCheck`). */
  hookCliCheck?: () => Promise<boolean>;
}): Promise<{
  result: PersonalizationResult;
  manifest: AgentKitManifest;
  stats: ApplyStats;
  /** Skill/pack ids left out of the manifest because their install skipped symlinks. */
  notRecorded: string[];
  /** Merge allow rows in .claude/settings.json while no CLI resolves for the guard hook. */
  mergeAllowWithoutCli?: string[];
}> {
  const planned = buildPersonalizationPlan(input.profile, input.report, input.registry);
  // Merged install stats: callers must fail loudly on stats.skippedSymlink
  // (see formatSkippedSymlinks); an id whose install skipped symlinks is not recorded.
  const stats = emptyStats();
  const componentResults: PersonalizationItem[] = [];
  const protectedPaths = new Set(input.manifest.protected ?? []);
  const packs = new Set(input.manifest.packs ?? []);
  const skills = new Set(input.manifest.skills ?? []);
  const notRecorded: string[] = [];

  for (const item of planned) {
    if (item.status !== "applied") {
      componentResults.push(item);
      continue;
    }
    if (item.kind === "skill") {
      const skill = allSkills(input.registry).find((entry) => entry.id === item.id);
      if (!skill) {
        componentResults.push({ ...item, status: "unavailable" });
        continue;
      }
      const target = path.posix.join(skillTargetDir(skill.path, skill.id), "SKILL.md");
      const files = await skillFileTargets(input.registryRoot, skill.path, skill.id);
      const [entry] = await customizedTargets(
        input.registryRoot,
        input.rootDir,
        files.filter(({ targetRel }) => targetRel === target),
      );
      if (entry) {
        componentResults.push({ ...item, status: "skipped-customized", path: target });
        protectedPaths.add(target);
        continue;
      }
      const skillStats = await installSkill(input.registryRoot, input.rootDir, skill);
      mergeStats(stats, skillStats);
      if (skillStats.skippedSymlink.length > 0) {
        notRecorded.push(item.id);
        componentResults.push({ ...item, status: "unavailable", path: target });
        continue;
      }
      skills.add(item.id);
      componentResults.push({ ...item, path: target });
      continue;
    }
    if (item.kind === "pack") {
      const customized = await customizedTargets(
        input.registryRoot,
        input.rootDir,
        await packFiles(input.registryRoot, item.id),
      );
      const packStats = await installPack(input.registryRoot, input.rootDir, item.id, {
        protectedGlobs: customized,
      });
      mergeStats(stats, packStats);
      for (const target of customized) protectedPaths.add(target);
      if (packStats.skippedSymlink.length > 0) {
        notRecorded.push(item.id);
        componentResults.push({ ...item, status: "unavailable" });
        continue;
      }
      packs.add(item.id);
      componentResults.push(
        customized.length > 0 ? { ...item, status: "skipped-customized" } : item,
      );
      continue;
    }
    componentResults.push(item);
  }

  const profileEvidence = uniqueEvidence([
    ...purposeEvidence(input.profile),
    ...(input.profile.stack.packageManagerEvidence ?? []),
    ...(input.profile.git.providerEvidence ?? []),
    ...input.profile.context.sources,
  ]);
  const fileResults = await Promise.all([
    createOwnedFile(
      input.rootDir,
      CONTEXT_PATH,
      renderProjectContext(input.profile, installedSkillItems(componentResults, skills)),
      profileEvidence,
    ),
    createOwnedFile(
      input.rootDir,
      AGENTS_PATH,
      `# Repository Agent Guidance\n\nUse \`${CONTEXT_PATH}\` for verified repository facts. Preserve existing project-owned guidance and request confirmation before adding optional integrations.\n`,
      profileEvidence,
    ),
  ]);
  protectedPaths.add(CONTEXT_PATH);
  protectedPaths.add(AGENTS_PATH);

  const claudeResults = await generateClaudeKitLoadArtifacts(input.rootDir);
  const claudeItems = claudeResults.map((artifact) => {
    protectedPaths.add(artifact.relativePath);
    return {
      kind: "file" as const,
      id: artifact.relativePath,
      path: artifact.relativePath,
      status: artifact.status,
      evidence: profileEvidence,
    };
  });

  const harnessItems: PersonalizationItem[] = [];
  let claudeSessionStartInstructions: string | undefined;
  let mergeAllowWithoutCli: string[] | undefined;
  for (const harness of input.harnesses ?? []) {
    const written = await harness.write({
      rootDir: input.rootDir,
      hookCliCheck: input.hookCliCheck,
    });
    for (const file of written.files) {
      protectedPaths.add(file.path);
      harnessItems.push({ kind: "file", id: file.path, ...file, evidence: profileEvidence });
    }
    stats.skippedSymlink.push(...written.skippedSymlink);
    if (written.manualSteps) claudeSessionStartInstructions = written.manualSteps;
    if (written.mergeAllowWithoutCli) mergeAllowWithoutCli = written.mergeAllowWithoutCli;
  }

  const ideDetection = await detectIde(input.rootDir);
  if (ideDetection.ide === "vscode" || ideDetection.ide === "other") {
    const git: GitDetection = {
      providerKind: input.profile.git.providerKind ?? "unknown",
      providerConfidence: input.profile.git.providerConfidence ?? "low",
      providerEvidence: input.profile.git.providerEvidence ?? [],
      remotes: input.profile.git.remotes ?? [],
      mode: input.profile.git.mode ?? "none",
      workflow: input.profile.git.workflow ?? "unknown",
      isDirty: input.profile.git.isDirty ?? false,
      hasLocalStaging: input.profile.git.hasLocalStaging ?? false,
      hasRemoteStaging: input.profile.git.hasRemoteStaging ?? false,
      provider: input.profile.git.provider,
      remoteUrl: input.profile.git.remoteUrl,
      remoteName: input.profile.git.remoteName,
      currentBranch: input.profile.git.currentBranch,
      defaultBranch: input.profile.git.defaultBranch,
    };
    const projectProfile: ProjectProfile = {
      rootDir: input.rootDir,
      stack: input.profile.stack,
      git,
      ide: ideDetection,
      infra: input.profile.infra,
      services: input.profile.services,
    };
    const vscodeResults = await generateVSCodeArtifacts(projectProfile);
    const ideEvidence: DetectionEvidence[] = [
      { source: "derived", value: `ide:${ideDetection.ide}` },
    ];
    for (const artifact of vscodeResults) {
      protectedPaths.add(artifact.relativePath);
      componentResults.push({
        kind: "file",
        id: artifact.relativePath,
        path: artifact.relativePath,
        status: artifact.status,
        evidence: ideEvidence,
      });
    }
  }

  const result: PersonalizationResult = {
    contractVersion: PERSONALIZATION_CONTRACT_VERSION,
    generatorVersion: input.generatorVersion,
    repositoryFingerprint: input.report.repositoryFingerprint,
    items: [...fileResults, ...claudeItems, ...harnessItems, ...componentResults],
    protectedPaths: [...protectedPaths].sort(),
    ...(claudeSessionStartInstructions ? { claudeSessionStartInstructions } : {}),
  };
  await writeJson(path.join(input.rootDir, RESULT_PATH), result);

  return {
    result,
    stats,
    notRecorded,
    ...(mergeAllowWithoutCli ? { mergeAllowWithoutCli } : {}),
    manifest: {
      ...input.manifest,
      packs: [...packs].sort(),
      skills: [...skills].sort(),
      protected: result.protectedPaths,
      personalization: {
        contractVersion: PERSONALIZATION_CONTRACT_VERSION,
        generatorVersion: input.generatorVersion,
        origin: "repository-profile",
        resultPath: RESULT_PATH,
      },
    },
  };
}

export async function readRepositoryProfile(rootDir: string): Promise<RepositoryProfile | null> {
  const target = path.join(rootDir, REPOSITORY_PROFILE_REL);
  if (!(await fileExists(target))) return null;
  return JSON.parse(await readFile(target, "utf8")) as RepositoryProfile;
}
