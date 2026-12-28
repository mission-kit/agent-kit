import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KIT_VERSION } from "../lifecycle/version.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { logger } from "../utils/logger.js";
import { initCommand } from "./init.js";
import { installCommand, performInstall } from "./install.js";

const OLD = "6.35.0";
const URL = "https://github.com/mission-kit/agent-kit";

/** Registry checkout that the remote resolution returns; no test here uses the network. */
const mockResolve = vi.hoisted(() => vi.fn());
vi.mock("../registry/resolve.js", async (original) => ({
  ...(await original<typeof import("../registry/resolve.js")>()),
  resolveRegistryRoot: mockResolve,
}));

async function serve(version: string): Promise<string> {
  const root = await makeTempDir("ak-install-pin-kit-");
  await mkdir(path.join(root, "registry"), { recursive: true });
  await writeFile(path.join(root, "registry", "registry.json"), "{}\n", "utf8");
  await writeFile(path.join(root, "package.json"), JSON.stringify({ version }), "utf8");
  mockResolve.mockImplementation(
    async (o: { registryPath?: string; registryUrl?: string; registryRef?: string }) =>
      o.registryPath
        ? { root, source: "flag" }
        : {
            root,
            source: "remote-cache",
            url: o.registryUrl ?? URL,
            ref: o.registryRef ?? "main",
          },
  );
  return root;
}

const manifestFile = (root: string) => path.join(root, ".cursor", "agent-kit.json");
const saved = async (root: string) => JSON.parse(await readFile(manifestFile(root), "utf8"));

async function makeRepo(ref?: string): Promise<string> {
  const root = await makeTempDir("ak-install-pin-repo-");
  if (!ref) return root;
  await mkdir(path.join(root, ".cursor"), { recursive: true });
  const manifest = { schemaVersion: 1, version: "6.34.0", registry: { url: URL, ref } };
  await writeFile(manifestFile(root), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return root;
}

describe("install over registry.ref pinned to a version tag", () => {
  const originalExitCode = process.exitCode;
  beforeEach(() => {
    mockResolve.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = originalExitCode;
  });

  it.each([
    ["install", installCommand],
    ["init", initCommand],
  ])("%s refuses before any fetch or write", async (_name, command) => {
    await serve(OLD);
    const root = await makeRepo(`v${OLD}`);
    const before = await readFile(manifestFile(root), "utf8");
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await (command.run as unknown as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
      args: { _: [], cwd: root, yes: true, "force-root": true, claude: false, qwen: false },
    });

    expect(process.exitCode).toBe(1);
    const printed = error.mock.calls.flat().join("\n");
    expect(printed).toContain(`pins registry.ref to v${OLD}`);
    expect(printed).toContain("agent-kit install --ref main");
    expect(mockResolve).not.toHaveBeenCalled();
    expect(await readFile(manifestFile(root), "utf8")).toBe(before);
    expect(await readdir(root)).toEqual([".cursor"]);
  });

  it("records the version of the installed files with an explicit --ref", async () => {
    await serve(OLD);
    const root = await makeRepo();
    await performInstall({ cwd: root, ref: `v${OLD}` });
    expect(await saved(root)).toMatchObject({ version: OLD, registry: { ref: `v${OLD}` } });
  });

  it("moves the pin with --ref main", async () => {
    await serve(KIT_VERSION);
    const root = await makeRepo(`v${OLD}`);
    await performInstall({ cwd: root, ref: "main" });
    expect(await saved(root)).toMatchObject({ version: KIT_VERSION, registry: { ref: "main" } });
  });

  it.each(["main", `v${KIT_VERSION}`, undefined])("installs as before with ref %s", async (ref) => {
    await serve(KIT_VERSION);
    const root = await makeRepo(ref);
    await performInstall({ cwd: root });
    expect(await saved(root)).toMatchObject({ version: KIT_VERSION });
  });

  it("does not look at the pin when the files come from --registry", async () => {
    const kit = await serve(KIT_VERSION);
    const root = await makeRepo(`v${OLD}`);
    await performInstall({ cwd: root, registry: kit });
    expect(await saved(root)).toMatchObject({ version: KIT_VERSION });
  });
});
