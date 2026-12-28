import { homedir } from "node:os";
import path from "node:path";
import { confirm, isCancel } from "@clack/prompts";
import { defineCommand } from "citty";
import { type RecordedHarnessesReport, reportRecordedHarnesses } from "../harness/selection.js";
import { feedInstallsRegistry } from "../installs/index.js";
import { assessEnvFile, type EnvFileReport } from "../invariants/env-file-guard.js";
import {
  assessHooksHealth,
  gitHooksPathOverride,
  type HooksHealthReport,
  installGitHooks,
  listGitHooksInstallDrift,
} from "../invariants/hooks-health.js";
import {
  type CliNpmLatest,
  fetchLatestCliNpmVersion,
  warnIfRunningCliBehindNpm,
} from "../lifecycle/check-updates.js";
import { loadContextConfig } from "../lifecycle/context-config.js";
import { findKitCliOnPath } from "../lifecycle/kit-bin.js";
import { refuseNextLayout } from "../lifecycle/next-layout.js";
import { cachedCliNpmLatest } from "../lifecycle/update-notice.js";
import { KIT_VERSION } from "../lifecycle/version.js";
import { loadAgentKitManifest } from "../manifest/index.js";
import {
  assessBranchProtection,
  type BranchProtectionReport,
  branchProtectionWarningLines,
} from "../readiness/branch-protection.js";
import {
  assessEnvironment,
  type EnvironmentReport,
  MIN_NODE_VERSION_LABEL,
  readBinVersion,
  resolveBinOnPath,
} from "../readiness/env-checks.js";
import {
  assessForgeEmail,
  type ForgeEmailReport,
  forgeEmailWarningLines,
} from "../readiness/forge-email.js";
import {
  assessGitEditor,
  type GitEditorReport,
  gitEditorAdvisoryLines,
} from "../readiness/git-editor.js";
import {
  assessInstallHealth,
  type InstallHealthGatherOptions,
  type InstallHealthReport,
  npmLatestCheckAllowed,
  summarizeInstallHealth,
  writeInstallHealthSnapshot,
} from "../readiness/install-health.js";
import {
  formatSecurityFiles,
  planSecurityFiles,
  securityBaselineLines,
  writeSecurityFiles,
} from "../readiness/security-files.js";
import { runSessionLoadCheck } from "../readiness/session-load.js";
import {
  stagingMergeRouteLines,
  stagingMergeWaitsForPerson,
} from "../readiness/staging-merge-route.js";
import { createReadinessReport } from "../scanner/readiness.js";
import {
  executeSafeReadinessFixes,
  linkedIgnoreNote,
  refreshRepositoryProfile,
} from "../scanner/safe-fixes.js";
import { runScanner } from "../scanner/scan.js";
import { writeReadinessSnapshot } from "../scanner/snapshot.js";
import {
  detectWorkspaceParent,
  type WorkspaceParentDetection,
  workspaceParentAdvisoryLines,
} from "../scanner/workspace-parent.js";
import type { ReadinessReport, SafeReadinessChange } from "../types.js";
import { readJson } from "../utils/fs.js";
import { KIT_PATHS } from "../utils/kit-paths.js";
import { logger } from "../utils/logger.js";
import { isNonInteractive } from "../utils/terminal.js";
import { withCliProgress } from "../welcome/visual-kit.js";

export interface DoctorResult {
  report: ReadinessReport;
  safeChanges: SafeReadinessChange[];
  hooks: HooksHealthReport;
  /** Harnesses the manifest records, against the files here. Absent without a manifest. */
  harnesses?: RecordedHarnessesReport;
  env: EnvironmentReport;
  /** `.env` hygiene: tracked / not gitignored → error; absent with `.env.example` → hint. */
  envFile: EnvFileReport;
  /**
   * Machine install health: global CLI vs npm latest, per-version node
   * manager, stale home-level install, stale registry pin, session load. Read-only; also
   * written to `.cursor/context/install-health.json` for Mission Control.
   */
  install: InstallHealthReport;
  /**
   * Whether the GitHub account's primary e-mail is public (visibility only, never
   * the address). Present only when the check ran.
   */
  forgeEmail?: ForgeEmailReport;
  /** Server-side protection of the default branch and `main` on GitHub. Present only when the check ran. */
  branchProtection?: BranchProtectionReport;
  /** A staging PR or MR waits for a person here: no server workflow and no written route. */
  stagingMergeWaitsForPerson?: boolean;
  /** Present only when git could open an editor in an agent shell started from here. */
  gitEditor?: GitEditorReport;
  /** Present only when `--refresh-profile` ran: whether the on-disk profile changed. */
  profileRefreshed?: boolean;
  /**
   * Essential checks completed via a last-resort deferral instead of
   * genuinely being ready (the scanner had no action for them). Visible so
   * "onboarding says complete" is never silently the same as "every essential
   * check is actually ready" — see /agent-kit-onboard's "Essential checks
   * cannot be completed by deferral [with an available action]" contract.
   * decisions/2026-07-28_onboarding-completion-nonessential-deferral.md,
   * Amend 2026-09-20 (dogfood/cursor_stack_detection_no_dart_flutter_subdir_override_2026_09_15.md, defect 4/6).
   */
  deferredEssentials: Array<{ checkId: string; reason: string }>;
  /**
   * Present only when cwd is a workspace parent (no kit manifest, but direct
   * child directories that have one). Nothing is written in that case.
   * Hotfix: public issue #96 (parent cwd hides project commands).
   */
  workspaceParent?: WorkspaceParentDetection;
}

interface OnboardingConfigShape {
  onboarding?: {
    deferredItems?: Array<{ checkId?: unknown; reason?: unknown }>;
  };
}

/** Ids of the checks that the user put off in `/agent-kit-onboard`. */
async function readDeferredIds(rootDir: string): Promise<Set<string>> {
  const config = await readJson<OnboardingConfigShape>(
    path.join(rootDir, KIT_PATHS.contract.config),
  ).catch(() => null);
  const items = config?.onboarding?.deferredItems;
  if (!Array.isArray(items)) return new Set();
  return new Set(items.flatMap(({ checkId }) => (typeof checkId === "string" ? [checkId] : [])));
}

async function readDeferredEssentials(
  rootDir: string,
  report: ReadinessReport,
): Promise<Array<{ checkId: string; reason: string }>> {
  const config = await readJson<OnboardingConfigShape>(
    path.join(rootDir, KIT_PATHS.contract.config),
  );
  const deferredItems = config?.onboarding?.deferredItems;
  if (!Array.isArray(deferredItems)) return [];
  const essentialIds = new Set(
    report.pillars
      .flatMap((pillar) => pillar.checks)
      .filter((check) => check.essential)
      .map((check) => check.id),
  );
  return deferredItems
    .filter(
      (item): item is { checkId: string; reason: string } =>
        typeof item?.checkId === "string" &&
        typeof item?.reason === "string" &&
        essentialIds.has(item.checkId),
    )
    .map((item) => ({ checkId: item.checkId, reason: item.reason }));
}

export interface DoctorOptions {
  fixSafe?: boolean;
  refreshProfile?: boolean;
  generatedAt?: string;
  /**
   * npm `latest` lookup for the global-CLI check. Absent = not checked (the
   * default, so tests and library callers never touch the network); the
   * command passes the real fetcher unless CI or `updateCheck.enabled: false`.
   */
  fetchNpmLatest?: () => Promise<CliNpmLatest | null>;
  /**
   * GitHub account e-mail visibility lookup. Absent = not checked, for the same
   * reason and under the same opt-outs as `fetchNpmLatest`.
   */
  assessForgeEmail?: () => Promise<ForgeEmailReport>;
  /** GitHub branch protection lookup. Absent = not checked, as for `assessForgeEmail`. */
  assessBranchProtection?: () => Promise<BranchProtectionReport>;
  /** Test seams for the install checks (env, platform, home, fs readers). */
  installHealth?: Partial<
    Pick<
      InstallHealthGatherOptions,
      | "env"
      | "platform"
      | "homeDir"
      | "nodeExecPath"
      | "realpathImpl"
      | "readFileImpl"
      | "existsImpl"
    >
  >;
}

/** Global CLI on PATH under either of its binary names. */
async function resolveCliBin(
  env: EnvironmentReport,
  procEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<{ binPath: string | null; binVersion: string | null }> {
  // The environment pillar already resolved it against the real PATH.
  if (procEnv === process.env && env.binPath) {
    return { binPath: env.binPath, binVersion: env.binVersion };
  }
  const hit = await findKitCliOnPath((bin) => resolveBinOnPath(bin, procEnv, platform)).catch(
    () => null,
  );
  return { binPath: hit, binVersion: hit ? await readBinVersion(hit).catch(() => null) : null };
}

async function runInstallHealth(
  rootDir: string,
  env: EnvironmentReport,
  options: DoctorOptions,
): Promise<InstallHealthReport> {
  const seams = options.installHealth ?? {};
  const procEnv = seams.env ?? process.env;
  const platform = seams.platform ?? process.platform;
  let latest: CliNpmLatest | null = null;
  const checked = options.fetchNpmLatest !== undefined;
  if (options.fetchNpmLatest) {
    latest = await options.fetchNpmLatest().catch(() => null);
  }
  const manifest = await loadAgentKitManifest(rootDir).catch(() => null);
  const bin = await resolveCliBin(env, procEnv, platform);
  const machine = await assessInstallHealth({
    cwd: rootDir,
    cliVersion: KIT_VERSION,
    npm: { checked, latest },
    binPath: bin.binPath,
    binVersion: bin.binVersion,
    npxRun: env.npxRun,
    manifest: manifest
      ? {
          version: manifest.version,
          registryUrl: manifest.registry?.url ?? null,
          registryRef: manifest.registry?.ref ?? null,
        }
      : null,
    ...seams,
    env: procEnv,
    platform,
  });
  const sessionLoad = await runSessionLoadCheck(rootDir, seams.homeDir ?? homedir());
  return summarizeInstallHealth([...machine.checks, sessionLoad]);
}

export async function runDoctor(cwd: string, options: DoctorOptions = {}): Promise<DoctorResult> {
  const rootDir = path.resolve(cwd);
  const hooks = await assessHooksHealth(rootDir);
  const envFile = await assessEnvFile(rootDir);
  const workspaceParent = await detectWorkspaceParent(rootDir);
  if (workspaceParent) {
    // Not a project: report read-only. No snapshot, no --fix-safe / --refresh-profile
    // writes, so `.cursor/` is never created in the parent folder.
    const scan = await runScanner(rootDir);
    const report = createReadinessReport(scan, {
      generatorVersion: KIT_VERSION,
      generatedAt: options.generatedAt,
    });
    const env = await assessEnvironment();
    return {
      report,
      safeChanges: [],
      hooks,
      env,
      envFile,
      // Machine-level checks still run; nothing is written in a parent folder.
      install: await runInstallHealth(rootDir, env, options),
      deferredEssentials: [],
      workspaceParent,
    };
  }
  // Environment pillar is read-only diagnostics; --fix-safe never runs env
  // self-heal (that's the future setup-global command), it just reports.
  const env = await assessEnvironment();
  const install = await runInstallHealth(rootDir, env, options);
  const [forgeEmail, branchProtection] = await Promise.all([
    options.assessForgeEmail?.(),
    options.assessBranchProtection?.(),
  ]);
  const mergeWaits = await stagingMergeWaitsForPerson(rootDir);
  const gitEditor = await assessGitEditor(
    rootDir,
    options.installHealth?.env,
    options.installHealth?.platform,
  );
  const manifest = await loadAgentKitManifest(rootDir).catch(() => null);
  const harnesses = manifest
    ? await reportRecordedHarnesses(rootDir, manifest.harnesses)
    : undefined;
  await writeInstallHealthSnapshot(rootDir, install, options.generatedAt).catch(() => undefined);
  if (options.fixSafe) {
    const execution = await executeSafeReadinessFixes(rootDir, {
      generatorVersion: KIT_VERSION,
      generatedAt: options.generatedAt,
    });
    await writeReadinessSnapshot(rootDir, execution.after);
    return {
      report: execution.after,
      safeChanges: execution.changes,
      hooks,
      harnesses,
      env,
      envFile,
      install,
      forgeEmail,
      branchProtection,
      stagingMergeWaitsForPerson: mergeWaits,
      gitEditor,
      deferredEssentials: await readDeferredEssentials(rootDir, execution.after),
    };
  }

  if (options.refreshProfile) {
    const refresh = await refreshRepositoryProfile(rootDir, {
      generatorVersion: KIT_VERSION,
      generatedAt: options.generatedAt,
    });
    const scan = await runScanner(rootDir);
    const report = createReadinessReport(scan, {
      generatorVersion: KIT_VERSION,
      generatedAt: options.generatedAt,
    });
    await writeReadinessSnapshot(rootDir, report);
    return {
      report,
      safeChanges: [],
      hooks,
      harnesses,
      env,
      envFile,
      install,
      forgeEmail,
      branchProtection,
      stagingMergeWaitsForPerson: mergeWaits,
      gitEditor,
      profileRefreshed: refresh.changed,
      deferredEssentials: await readDeferredEssentials(rootDir, report),
    };
  }

  const scan = await runScanner(rootDir);
  const report = createReadinessReport(scan, {
    generatorVersion: KIT_VERSION,
    generatedAt: options.generatedAt,
  });
  await writeReadinessSnapshot(rootDir, report);
  return {
    report,
    safeChanges: [],
    hooks,
    harnesses,
    env,
    envFile,
    install,
    forgeEmail,
    branchProtection,
    stagingMergeWaitsForPerson: mergeWaits,
    gitEditor,
    deferredEssentials: await readDeferredEssentials(rootDir, report),
  };
}

const INSTALL_SEVERITY_LABEL = { ok: "ok", warning: "WARN", info: "info" } as const;

export function printInstallHealth(install: InstallHealthReport): void {
  console.log("install:");
  for (const item of install.checks) {
    console.log(`  - ${item.label}: ${INSTALL_SEVERITY_LABEL[item.severity]} (${item.detail})`);
    if (item.fix && item.severity !== "ok") {
      console.log(`    ${item.fixKind === "config-line" ? "add" : "fix"}: ${item.fix}`);
    }
  }
}

export function printEnvFile(envFile: EnvFileReport): void {
  if (envFile.status === "none") return;
  const label = { ok: "ok", error: "ERROR", info: "hint" }[envFile.severity];
  console.log(`env file: ${label} (${envFile.detail})`);
  if (envFile.fix && envFile.severity !== "ok") console.log(`  fix: ${envFile.fix}`);
}

export function printDoctorSummary(
  result: DoctorResult,
  rootDir: string,
  deferredChecks: ReadonlySet<string> = new Set(),
): void {
  if (result.workspaceParent) {
    for (const line of workspaceParentAdvisoryLines(rootDir, result.workspaceParent, "doctor")) {
      console.log(line);
    }
    return;
  }
  const { summary, pendingActions } = result.report;
  const fixed = result.safeChanges.filter((change) => change.status === "applied").length;
  const nextAction = pendingActions[0];
  console.log("Repository readiness");
  console.log(
    `  ready: ${summary.ready}, choices: ${summary.needs_choice}, manual: ${summary.manual}, blocked: ${summary.blocked}`,
  );
  console.log(`  safe fixes applied: ${fixed}`);
  const linkedIgnore = linkedIgnoreNote(result.safeChanges);
  if (linkedIgnore) console.log(`  ${linkedIgnore}`);
  console.log(`  pending actions: ${pendingActions.length}`);
  if (result.profileRefreshed !== undefined) {
    console.log(
      `  profile refreshed: ${result.profileRefreshed ? "yes (facts changed)" : "no (already current)"}`,
    );
  }
  for (const item of result.deferredEssentials) {
    console.log(`  Deferred essential: ${item.checkId} — ${item.reason}`);
  }
  console.log(`hooks: ${result.hooks.status}`);
  if (result.hooks.reasons.length > 0) {
    for (const reason of result.hooks.reasons.slice(0, 5)) {
      console.log(`  - ${reason}`);
    }
  }
  if (result.hooks.advisories.length > 0) {
    console.log("hooks advisories (soft; doctor --install-git-hooks installs the git hooks):");
    for (const tip of result.hooks.advisories.slice(0, 5)) {
      console.log(`  - ${tip}`);
    }
  }

  if (result.harnesses) {
    console.log(`harnesses: ${result.harnesses.summary}`);
    for (const line of result.harnesses.advisories) console.log(`  - ${line}`);
  }

  printEnvFile(result.envFile);

  console.log("environment:");
  const pathLabel = result.env.binOnPath
    ? `ok (v${result.env.binVersion ?? "unknown"} at ${result.env.binPath})`
    : result.env.npxRun
      ? "not installed (this run is npx, from the npm cache)"
      : "MISSING";
  console.log(`  - bin on PATH (missionkit or agent-kit): ${pathLabel}`);
  console.log(
    `  - npm prefix writable: ${result.env.npmPrefixWritable ? "ok" : "BLOCKED"}${
      result.env.npmPrefix.prefix ? ` (${result.env.npmPrefix.prefix})` : ""
    }`,
  );
  if (!result.env.npmPrefixWritable && result.env.npmPrefix.reason) {
    console.log(`    - ${result.env.npmPrefix.reason}`);
  }
  console.log(
    `  - node version >= ${MIN_NODE_VERSION_LABEL}: ${result.env.nodeVersionOk ? "ok" : "TOO OLD"} (${result.env.nodeVersion})`,
  );
  console.log(
    `  - shell profile: ${result.env.shellProfile ?? "not detected (zsh/bash only)"}${
      result.env.shell ? ` (shell: ${result.env.shell})` : ""
    }`,
  );

  printInstallHealth(result.install);

  for (const line of forgeEmailWarningLines(result.forgeEmail)) console.log(line);
  for (const line of branchProtectionWarningLines(result.branchProtection)) console.log(line);
  for (const line of stagingMergeRouteLines(result.stagingMergeWaitsForPerson)) console.log(line);
  for (const line of securityBaselineLines(result.report.scan, deferredChecks)) console.log(line);
  for (const line of gitEditorAdvisoryLines(result.gitEditor)) console.log(line);

  // Check for ALLOW_MAIN_PUSH environment variable
  if (process.env.ALLOW_MAIN_PUSH === "1") {
    console.log("⚠️  WARNING: ALLOW_MAIN_PUSH=1 is set in environment");
    console.log("   This disables main-push protection for agent Shell commands.");
    console.log("   Consider unsetting it: unset ALLOW_MAIN_PUSH");
  }

  console.log(
    nextAction
      ? `Next: ${nextAction.recommendation}`
      : "Next: repository readiness checks are complete",
  );
}

export interface GitHooksOfferOptions {
  /** `--install-git-hooks`: the operator asked for the install. */
  flag: boolean;
  /** A TTY run that may ask (not --json, not CI, not AGENT_KIT_YES). */
  interactive: boolean;
  confirmImpl?: (message: string) => Promise<boolean>;
  print?: (line: string) => void;
}

const defaultHooksConfirm = async (message: string): Promise<boolean> => {
  const answer = await confirm({ message, initialValue: false });
  return !isCancel(answer) && Boolean(answer);
};

/**
 * Install drifted git hooks only on an explicit operator yes: the flag, or a
 * TTY confirm that defaults to no. Non-interactive runs without the flag write
 * nothing. Returns the hook names written.
 */
export async function offerGitHooksInstall(
  rootDir: string,
  options: GitHooksOfferOptions,
): Promise<string[]> {
  const print = options.print ?? ((line: string) => console.log(line));
  const drift = await listGitHooksInstallDrift(rootDir);
  if (drift.length === 0) return [];
  const override = await gitHooksPathOverride(rootDir);
  if (override) {
    if (options.flag || options.interactive) {
      print(
        `git hooks not installed: core.hooksPath is \`${override}\`, so git runs hooks from there, not .git/hooks. Copy git-hooks/* there, or point core.hooksPath at git-hooks.`,
      );
    }
    return [];
  }
  const names = drift
    .map((d) => (d.kind === "missing" ? d.name : `${d.name} (replace; old copy kept as .bak)`))
    .join(", ");
  if (!options.flag) {
    if (!options.interactive) return [];
    const ask = options.confirmImpl ?? defaultHooksConfirm;
    const yes = await ask(`Install the kit git hooks into .git/hooks now: ${names}?`);
    if (!yes) return [];
  }
  const written = await installGitHooks(rootDir);
  if (written.length > 0) print(`git hooks installed: ${written.join(", ")} (from git-hooks/)`);
  return written;
}

export const doctorCommand = defineCommand({
  meta: {
    name: "doctor",
    description: "Diagnose repository readiness; optional --fix-safe local repairs.",
  },
  args: {
    cwd: {
      type: "string",
      default: process.cwd(),
    },
    json: {
      type: "boolean",
      description: "Print deterministic machine-readable JSON without status messages",
      default: false,
    },
    "fix-safe": {
      type: "boolean",
      description: "Apply only local, reversible, merge-safe readiness fixes",
      default: false,
    },
    "install-git-hooks": {
      type: "boolean",
      description:
        "Copy missing or outdated git-hooks/* into .git/hooks (main-branch and agent-signature guards). Without it, an interactive run asks first",
      default: false,
    },
    "refresh-profile": {
      type: "boolean",
      description: `Reconcile ${KIT_PATHS.contract.profile} with current scanner facts: fresh values win on shared keys, unrecognized existing keys are preserved`,
      default: false,
    },
    "security-files": {
      type: "enum",
      options: ["show", "write"],
      description:
        "Only this, no diagnosis: show, or write, the missing dependency update configuration (Dependabot on GitHub, Renovate on GitLab) and SECURITY.md. A file that exists is never changed",
    },
    "private-reporting-on": {
      type: "boolean",
      description:
        "With --security-files, on GitHub: you confirm that private vulnerability reporting is on, so SECURITY.md can point to it",
      default: false,
    },
  },
  async run({ args }) {
    // doctor writes its reports into the kit folder, and --fix-safe more than that.
    if (await refuseNextLayout(args.cwd)) return;
    const mode = args["security-files"];
    if (mode === "show" || mode === "write") {
      const root = path.resolve(args.cwd);
      const files = planSecurityFiles(await runScanner(root), {
        privateReportingOn: args["private-reporting-on"],
      });
      if (mode === "write") await writeSecurityFiles(root, files);
      const lines = args.json ? [JSON.stringify(files, null, 2)] : formatSecurityFiles(files, mode);
      for (const line of lines) console.log(line);
      return;
    }
    if (!args.json) {
      // npm latest comes from the machine notice cache (one lookup a day); no
      // config.json stamp, so a consumer repo gains no new file.
      await warnIfRunningCliBehindNpm(args.cwd, {
        warn: (message) => logger.warn(message),
        stamp: false,
        fetchLatest: async () => (await cachedCliNpmLatest())?.version ?? null,
      });
    }
    const npmAllowed = npmLatestCheckAllowed(
      process.env,
      await loadContextConfig(path.resolve(args.cwd)).catch(() => null),
    );
    // The flag installs before the diagnosis, so the report reads the installed hooks.
    if (args["install-git-hooks"]) {
      await offerGitHooksInstall(path.resolve(args.cwd), {
        flag: true,
        interactive: false,
        print: args.json ? () => {} : (line) => logger.success(line),
      });
    }
    const run = () =>
      runDoctor(args.cwd, {
        fixSafe: args["fix-safe"],
        refreshProfile: args["refresh-profile"],
        fetchNpmLatest: npmAllowed ? () => fetchLatestCliNpmVersion() : undefined,
        assessForgeEmail: npmAllowed ? () => assessForgeEmail() : undefined,
        assessBranchProtection: npmAllowed
          ? () => assessBranchProtection(path.resolve(args.cwd))
          : undefined,
      });
    const result = args.json ? await run() : await withCliProgress("doctor", run);
    // Silent and fail-open; adds a row only when this folder holds a kit manifest.
    await feedInstallsRegistry(path.resolve(args.cwd));
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    const root = path.resolve(args.cwd);
    printDoctorSummary(result, root, await readDeferredIds(root));
    if (!args["install-git-hooks"]) {
      await offerGitHooksInstall(path.resolve(args.cwd), {
        flag: false,
        interactive: !isNonInteractive(),
      });
    }
  },
});
