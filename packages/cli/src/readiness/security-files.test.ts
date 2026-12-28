import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { detectEcosystems, detectSecurityBaseline } from "../scanner/detect-security-baseline.js";
import { createReadinessReport } from "../scanner/readiness.js";
import { runScanner } from "../scanner/scan.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import type { GitDetection, ScanResult } from "../types.js";
import {
  formatSecurityFiles,
  planSecurityFiles,
  repositoryWebUrl,
  securityBaselineLines,
  writeSecurityFiles,
} from "./security-files.js";

async function folder(files: Record<string, string>): Promise<string> {
  const root = await makeTempDir("ak-security-");
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  return root;
}

function scanOf(
  baseline: ScanResult["securityBaseline"],
  git: Partial<GitDetection>,
): Pick<ScanResult, "git" | "securityBaseline"> {
  return { securityBaseline: baseline, git: git as GitDetection };
}

const GITHUB = { provider: "github", remoteUrl: "git@github.com:acme/shop.git" } as const;
const GITLAB = {
  provider: "gitlab",
  remoteUrl: "https://git.example.org/team/sub/shop.git",
} as const;

describe("detectEcosystems", () => {
  it("names one ecosystem per manifest, with its folders", () => {
    const one = (file: string) => detectEcosystems([file]).map(({ id }) => id);
    expect(one("package.json")).toEqual(["npm"]);
    expect(one("requirements-dev.txt")).toEqual(["pip"]);
    expect(one("Gemfile")).toEqual(["bundler"]);
    expect(one("go.mod")).toEqual(["gomod"]);
    expect(one("Cargo.toml")).toEqual(["cargo"]);
    expect(one("composer.json")).toEqual(["composer"]);
    expect(one("pom.xml")).toEqual(["maven"]);
    expect(one("build.gradle.kts")).toEqual(["gradle"]);
    expect(one("mix.exs")).toEqual(["mix"]);
    expect(one("pubspec.yaml")).toEqual(["pub"]);
    expect(one("src/App.csproj")).toEqual(["nuget"]);
    expect(one("Dockerfile")).toEqual(["docker"]);
    expect(one(".github/workflows/ci.yml")).toEqual(["github-actions"]);
    expect(one("README.md")).toEqual([]);
  });

  it("counts a workspace member once, a project with its own lockfile apart", () => {
    expect(
      detectEcosystems([
        "package.json",
        "pnpm-lock.yaml",
        "packages/ui/package.json",
        "tools/bot/package.json",
        "tools/bot/package-lock.json",
        "services/api/go.mod",
        "services/web/go.mod",
      ]),
    ).toEqual([
      { id: "npm", directories: ["/", "/tools/bot"] },
      { id: "gomod", directories: ["/services/api", "/services/web"] },
    ]);
  });

  it("tells uv from pip and Bun from npm by the lockfile", () => {
    expect(detectEcosystems(["pyproject.toml", "uv.lock", "libs/a/pyproject.toml"])).toEqual([
      { id: "uv", directories: ["/"] },
    ]);
    expect(detectEcosystems(["package.json", "bun.lock", "apps/web/package.json"])).toEqual([
      { id: "bun", directories: ["/"] },
    ]);
  });

  it("leaves out fixtures, vendored code and dot folders", () => {
    expect(
      detectEcosystems([
        "test/fixtures/a/package.json",
        "vendor/x/go.mod",
        "examples/demo/Cargo.toml",
        ".devcontainer/Dockerfile",
      ]),
    ).toEqual([]);
  });
});

describe("detectSecurityBaseline", () => {
  it.each([
    [".github/dependabot.yml", "version: 2\n"],
    [".gitlab/renovate.json5", "{}"],
    [".renovaterc", "{}"],
    ["renovate.jsonc", "{}"],
  ])("accepts %s as an update tool", async (file, text) => {
    const root = await folder({ [file]: text });
    expect((await detectSecurityBaseline(root, [])).updateConfig).toBe(file);
  });

  it("accepts the renovate key of package.json, and each place of SECURITY.md", async () => {
    const root = await folder({
      "package.json": '{"renovate":{}}',
      "docs/SECURITY.md": "x",
    });
    expect(await detectSecurityBaseline(root, ["package.json"])).toEqual({
      ecosystems: [{ id: "npm", directories: ["/"] }],
      updateConfig: "package.json#renovate",
      disclosureFile: "docs/SECURITY.md",
    });
  });
});

describe("readiness", () => {
  it("adds two advisory checks and never an essential one", async () => {
    const root = await folder({ "package.json": '{"name":"a"}' });
    const scan = await runScanner(root);
    const report = createReadinessReport(scan, { generatorVersion: "0" });
    const checks = report.pillars.flatMap((pillar) => pillar.checks);
    const mine = checks.filter(({ id }) =>
      ["safety.dependency-updates", "safety.disclosure"].includes(id),
    );
    expect(mine.map(({ status, essential }) => [status, essential])).toEqual([
      ["manual", false],
      ["manual", false],
    ]);
    expect(securityBaselineLines(scan, new Set())).toEqual([
      expect.stringContaining("no update tool for npm; no SECURITY.md"),
    ]);
    expect(securityBaselineLines(scan, new Set(["safety.disclosure"]))[0]).not.toContain(
      "SECURITY.md",
    );
    expect(
      securityBaselineLines(scan, new Set(["safety.disclosure", "safety.dependency-updates"])),
    ).toEqual([]);
  });

  it("asks for no update tool where there are no packages", async () => {
    const scan = await runScanner(await folder({ Dockerfile: "FROM scratch\n" }));
    expect(securityBaselineLines(scan, new Set())[0]).not.toContain("update tool");
  });
});

describe("planSecurityFiles", () => {
  const baseline = {
    ecosystems: [
      { id: "npm", directories: ["/", "/tools/bot"] },
      { id: "github-actions", directories: ["/"] },
    ],
  };

  it("GitHub: a Dependabot file for the staging branch, and SECURITY.md only once the channel is on", () => {
    const scan = scanOf(baseline, { ...GITHUB, hasRemoteStaging: true });
    const [updates, policy] = planSecurityFiles(scan).files;
    expect(updates).toMatchObject({ path: ".github/dependabot.yml", state: "missing" });
    expect(updates?.content).toBe(`version: 2
updates:
  - package-ecosystem: npm
    directories:
      - "/"
      - "/tools/bot"
    target-branch: staging
    schedule:
      interval: weekly
    groups:
      # One pull request for minor and patch updates; a major update gets its own.
      npm-minor-patch:
        patterns: ["*"]
        update-types: [minor, patch]
  - package-ecosystem: github-actions
    directories:
      - "/"
    target-branch: staging
    schedule:
      interval: weekly
    groups:
      # One pull request for minor and patch updates; a major update gets its own.
      github-actions-minor-patch:
        patterns: ["*"]
        update-types: [minor, patch]
`);
    expect(policy).toMatchObject({ path: "SECURITY.md", state: "waits" });
    const confirmed = planSecurityFiles(scan, { privateReportingOn: true }).files[1];
    expect(confirmed?.state).toBe("missing");
    expect(confirmed?.content).toContain("https://github.com/acme/shop/security/advisories/new");
    expect(confirmed?.content).not.toMatch(/@/);
  });

  it("GitLab: a Renovate file and a confidential issue, nothing to turn on first", () => {
    const { files } = planSecurityFiles(scanOf(baseline, GITLAB));
    expect(files.map(({ path: file, state }) => [file, state])).toEqual([
      ["renovate.json", "missing"],
      ["SECURITY.md", "missing"],
    ]);
    const config = JSON.parse(files[0]?.content ?? "");
    expect(config.extends).toEqual(["config:recommended", "group:allNonMajor", "schedule:weekly"]);
    expect(config).not.toHaveProperty("baseBranchPatterns");
    expect(files[1]?.content).toContain(
      "https://git.example.org/team/sub/shop/-/issues/new?issue[confidential]=true",
    );
  });

  it("offers no file for an unknown forge, and says where each tool looks", () => {
    const report = planSecurityFiles(scanOf(baseline, {}));
    expect(report).toMatchObject({ forge: "unknown", files: [] });
    expect(formatSecurityFiles(report, "show").join("\n")).toMatch(/dependabot\.yml.*renovate/);
  });

  it("writes only what is missing, and leaves a file that appeared meanwhile", async () => {
    const root = await folder({ ".github/dependabot.yml": "mine\n" });
    const report = planSecurityFiles(scanOf(baseline, GITHUB), { privateReportingOn: true });
    await writeSecurityFiles(root, report);
    expect(report.files.map(({ state }) => state)).toEqual(["exists", "written"]);
    expect(await readFile(path.join(root, ".github/dependabot.yml"), "utf8")).toBe("mine\n");
    expect(await readFile(path.join(root, "SECURITY.md"), "utf8")).toContain("# Security policy");
  });
});

it("repositoryWebUrl reads the usual remote forms", () => {
  expect(repositoryWebUrl("git@github.com:acme/shop.git")).toBe("https://github.com/acme/shop");
  expect(repositoryWebUrl("ssh://git@git.example.org:2222/team/shop.git")).toBe(
    "https://git.example.org/team/shop",
  );
  expect(repositoryWebUrl("https://user:x@github.com/acme/shop")).toBe(
    "https://github.com/acme/shop",
  );
  expect(repositoryWebUrl("/srv/git/shop.git")).toBeNull();
  expect(repositoryWebUrl(undefined)).toBeNull();
});
