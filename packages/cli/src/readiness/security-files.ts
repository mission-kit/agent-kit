/**
 * The two files of the consumer security baseline (ADR 2026-12-24_consumer-security-baseline,
 * decisions 3 to 5): an update configuration and a SECURITY.md, for the forge of the
 * repository. `/agent-kit-onboard` shows or writes them after a yes. A file that exists is never
 * changed, and no setting of the forge is read or changed.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { cliCommand } from "../lifecycle/npx-run.js";
import { packageEcosystems } from "../scanner/detect-security-baseline.js";
import type { ScanResult } from "../types.js";

export type SecurityFilesMode = "show" | "write";

export interface SecurityFile {
  path: string;
  state: "missing" | "written" | "exists" | "waits";
  /** Why the file is not written, or which file is there. */
  note?: string;
  content?: string;
}

export interface SecurityFilesReport {
  forge: "github" | "gitlab" | "unknown";
  files: SecurityFile[];
  /** What the owner turns on, and where. */
  settings: string[];
}

type SecurityScan = Pick<ScanResult, "git" | "securityBaseline">;

/** `https://host/owner/name` of the remote; null when it is not a web host. */
export function repositoryWebUrl(remoteUrl: string | undefined): string | null {
  if (!remoteUrl) return null;
  const scp = remoteUrl.match(/^[^@/]+@([^:/]+):(.+)$/);
  let host = scp?.[1];
  let name = scp?.[2];
  if (!host) {
    try {
      const url = new URL(remoteUrl);
      host = url.protocol.startsWith("http") ? url.host : url.hostname;
      name = url.pathname;
    } catch {
      return null;
    }
  }
  const bare = name
    ?.replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  return host && bare?.includes("/") ? `https://${host}/${bare}` : null;
}

const stagingBranch = ({ git }: SecurityScan) =>
  git.hasLocalStaging || git.hasRemoteStaging ? "staging" : null;

export function renderDependabot(scan: SecurityScan): string {
  const staging = stagingBranch(scan);
  const blocks = (scan.securityBaseline?.ecosystems ?? []).map(({ id, directories }) =>
    [
      `  - package-ecosystem: ${id}`,
      "    directories:",
      ...directories.map((dir) => `      - ${JSON.stringify(dir)}`),
      ...(staging ? [`    target-branch: ${staging}`] : []),
      "    schedule:",
      "      interval: weekly",
      "    groups:",
      "      # One pull request for minor and patch updates; a major update gets its own.",
      `      ${id}-minor-patch:`,
      '        patterns: ["*"]',
      "        update-types: [minor, patch]",
    ].join("\n"),
  );
  return `${["version: 2", "updates:", ...blocks].join("\n")}\n`;
}

/** Renovate finds the package managers by itself, so the file does not list them. */
export function renderRenovate(scan: SecurityScan): string {
  const staging = stagingBranch(scan);
  const config = {
    $schema: "https://docs.renovatebot.com/renovate-schema.json",
    extends: ["config:recommended", "group:allNonMajor", "schedule:weekly"],
    ...(staging ? { baseBranchPatterns: [staging] } : {}),
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

export function renderSecurityPolicy(forge: "github" | "gitlab", url: string): string {
  const how =
    forge === "github"
      ? `Report it in private on GitHub: ${url}/security/advisories/new`
      : `Open a confidential issue on GitLab: ${url}/-/issues/new?issue[confidential]=true\n\nKeep the "confidential" option on, so that only the members of the project can read it.`;
  return `# Security policy

Please do not report a vulnerability in a public issue, a pull request or a discussion.

${how}

Say which version or commit you used, how to reproduce the problem and what it allows.
`;
}

function settingsFor(forge: SecurityFilesReport["forge"], url: string | null): string[] {
  if (forge === "github") {
    return [
      `Turn on in the repository settings${url ? ` (${url}/settings/security_analysis)` : ""}: Dependabot alerts, Dependabot security updates and, in a public repository, private vulnerability reporting.`,
      "In a public repository, also turn on the default setup of CodeQL, on the same page.",
      "Dependabot reads its file from the default branch. Security updates go there too, also when the file names another branch.",
    ];
  }
  if (forge === "gitlab") {
    return [
      "Renovate has to run: install the Mend Renovate app for GitLab.com, or run it yourself (https://docs.renovatebot.com/modules/platform/gitlab/). It reads its file from the default branch.",
      "The dependency scanning of GitLab itself is part of the Ultimate tier; nothing here needs it.",
    ];
  }
  return [
    "The forge is not known, so no file is offered. GitHub reads .github/dependabot.yml; elsewhere Renovate reads renovate.json. Put SECURITY.md in the root.",
  ];
}

export function planSecurityFiles(
  scan: SecurityScan,
  options: { privateReportingOn?: boolean } = {},
): SecurityFilesReport {
  const { provider, remoteUrl } = scan.git;
  const forge = provider === "github" || provider === "gitlab" ? provider : "unknown";
  const url = repositoryWebUrl(remoteUrl);
  const report: SecurityFilesReport = { forge, files: [], settings: settingsFor(forge, url) };
  const baseline = scan.securityBaseline;
  if (!baseline || forge === "unknown") return report;

  const updatePath = forge === "github" ? ".github/dependabot.yml" : "renovate.json";
  if (baseline.updateConfig) {
    report.files.push({ path: baseline.updateConfig, state: "exists" });
  } else if (packageEcosystems(baseline).length > 0) {
    const content = forge === "github" ? renderDependabot(scan) : renderRenovate(scan);
    report.files.push({ path: updatePath, state: "missing", content });
  }

  if (baseline.disclosureFile) {
    report.files.push({ path: baseline.disclosureFile, state: "exists" });
  } else if (!url) {
    report.files.push({
      path: "SECURITY.md",
      state: "waits",
      note: "the web address of the repository is not known from its remote",
    });
  } else {
    const waits = forge === "github" && !options.privateReportingOn;
    report.files.push({
      path: "SECURITY.md",
      state: waits ? "waits" : "missing",
      ...(waits
        ? {
            note: "private vulnerability reporting has to be on first; a policy that points to a closed channel is worse than none",
          }
        : {}),
      content: renderSecurityPolicy(forge, url),
    });
  }
  return report;
}

/** Write the missing files. `wx`: a file that appeared meanwhile stays as it is. */
export async function writeSecurityFiles(root: string, report: SecurityFilesReport): Promise<void> {
  for (const file of report.files) {
    if (file.state !== "missing" || !file.content) continue;
    const target = path.join(root, file.path);
    await mkdir(path.dirname(target), { recursive: true });
    try {
      await writeFile(target, file.content, { flag: "wx" });
      file.state = "written";
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      file.state = "exists";
    }
  }
}

export function formatSecurityFiles(
  report: SecurityFilesReport,
  mode: SecurityFilesMode,
): string[] {
  const lines: string[] = [];
  for (const file of report.files) {
    lines.push(`${file.state.padEnd(8)}${file.path}${file.note ? `: ${file.note}` : ""}`);
    if (mode === "show" && file.content) {
      lines.push(
        ...file.content
          .trimEnd()
          .split("\n")
          .map((line) => `    ${line}`),
        "",
      );
    }
  }
  if (report.files.length === 0 && report.forge !== "unknown") lines.push("No file is missing.");
  return [
    ...lines,
    "Yours to do, the kit does not change settings:",
    ...report.settings.map((line) => `  - ${line}`),
  ];
}

/** Doctor lines; none for a check that is ready or that the user put off in onboarding. */
export function securityBaselineLines(
  scan: Pick<ScanResult, "securityBaseline">,
  deferred: ReadonlySet<string>,
): string[] {
  const baseline = scan.securityBaseline;
  if (!baseline) return [];
  const packages = packageEcosystems(baseline);
  const missing = [
    ...(packages.length > 0 && !baseline.updateConfig && !deferred.has("safety.dependency-updates")
      ? [`no update tool for ${packages.join(", ")}`]
      : []),
    ...(baseline.disclosureFile || deferred.has("safety.disclosure") ? [] : ["no SECURITY.md"]),
  ];
  if (missing.length === 0) return [];
  return [
    `security baseline (advisory): ${missing.join("; ")}. /agent-kit-onboard offers the files, or see them with \`${cliCommand("doctor --security-files show")}\``,
  ];
}
