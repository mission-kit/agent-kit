import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { KIT_VERSION } from "../lifecycle/version.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { applyUpdateAtRoot } from "./update.js";
import { planRow } from "./update-all.js";

const OLD = "6.35.0";
const URL = "https://github.com/mission-kit/agent-kit";

const mocks = vi.hoisted(() => ({
  sync: vi.fn(async () => ({
    written: [],
    removed: [],
    collisions: [],
    skippedProtected: [],
    missing: [],
    unchanged: [],
    preservedCustomized: [],
    skippedSymlink: [],
  })),
  /** Registry checkout that the remote resolution returns; no test here uses the network. */
  resolve: vi.fn(),
}));

vi.mock("../lifecycle/sync.js", () => ({ syncFromManifest: mocks.sync }));
vi.mock("../registry/resolve.js", async (original) => ({
  ...(await original<typeof import("../registry/resolve.js")>()),
  resolveRegistryRoot: mocks.resolve,
}));

async function makeKit(version: string): Promise<string> {
  const kit = await makeTempDir("ak-pinned-kit-");
  await mkdir(path.join(kit, "registry"), { recursive: true });
  await writeFile(path.join(kit, "registry", "registry.json"), "{}\n", "utf8");
  await mkdir(path.join(kit, "packages", "cli"), { recursive: true });
  await writeFile(
    path.join(kit, "packages", "cli", "package.json"),
    JSON.stringify({ version }),
    "utf8",
  );
  return kit;
}

async function makeConsumer(ref: string | undefined, version = "6.34.0"): Promise<string> {
  const root = await makeTempDir("ak-pinned-repo-");
  await mkdir(path.join(root, ".cursor"), { recursive: true });
  const manifest = {
    schemaVersion: 1,
    version,
    ...(ref ? { registry: { url: URL, ref } } : {}),
    installedAt: "2026-07-30T00:00:00.000Z",
  };
  await writeFile(manifestFile(root), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return root;
}

const manifestFile = (root: string) => path.join(root, ".cursor", "agent-kit.json");
const saved = async (root: string) => JSON.parse(await readFile(manifestFile(root), "utf8"));

/** The remote registry serves `version` for whatever ref the CLI resolves. */
async function serve(version: string) {
  const root = await makeKit(version);
  mocks.resolve.mockImplementation(async (o: { registryUrl?: string; registryRef?: string }) => ({
    root,
    source: "remote-cache",
    url: o.registryUrl ?? URL,
    ref: o.registryRef ?? "main",
  }));
}

describe("registry.ref pinned to a version tag", () => {
  beforeEach(() => {
    mocks.sync.mockClear();
    mocks.resolve.mockReset();
  });

  it.each([`v${OLD}`, OLD])("refuses %s before any fetch or write", async (ref) => {
    await serve(OLD);
    const root = await makeConsumer(ref);
    const before = await readFile(manifestFile(root), "utf8");

    const result = await applyUpdateAtRoot(root, { claude: false, qwen: false });

    expect(result.status).toBe("refused");
    const { reason } = result as { reason: string };
    expect(reason).toContain(`pins registry.ref to ${ref}`);
    expect(reason).toContain("agent-kit update --ref main");
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(await readFile(manifestFile(root), "utf8")).toBe(before);
  });

  it("applies with an explicit --ref and records the version of the installed files", async () => {
    await serve(OLD);
    const root = await makeConsumer("main");
    const result = await applyUpdateAtRoot(root, { ref: `v${OLD}`, claude: false, qwen: false });
    expect(result).toMatchObject({ status: "applied", toVersion: OLD });
    expect(await saved(root)).toMatchObject({ version: OLD, registry: { ref: `v${OLD}` } });
  });

  it("moves the pin with --ref main", async () => {
    await serve(KIT_VERSION);
    const root = await makeConsumer(`v${OLD}`);
    const result = await applyUpdateAtRoot(root, { ref: "main", claude: false, qwen: false });
    expect(result.status).toBe("applied");
    expect(await saved(root)).toMatchObject({ version: KIT_VERSION, registry: { ref: "main" } });
  });

  it.each(["main", undefined, `v${KIT_VERSION}`])(
    "applies as before with registry.ref %s",
    async (ref) => {
      await serve(KIT_VERSION);
      const root = await makeConsumer(ref);
      const result = await applyUpdateAtRoot(root, { claude: false, qwen: false });
      expect(result).toMatchObject({ status: "applied", toVersion: KIT_VERSION });
    },
  );

  it("does not look at the pin when the files come from --registry", async () => {
    const kit = await makeKit(KIT_VERSION);
    mocks.resolve.mockResolvedValue({ root: kit, source: "flag" });
    const root = await makeConsumer(`v${OLD}`);
    const result = await applyUpdateAtRoot(root, { registry: kit, claude: false, qwen: false });
    expect(result.status).toBe("applied");
  });

  it("is a skip reason in the update --all plan, also when the manifest reads as current", async () => {
    const inspect = { tmpRoots: [], home: "/nonexistent" };
    for (const version of ["6.34.0", KIT_VERSION]) {
      const root = await makeConsumer(`v${OLD}`, version);
      const row = await planRow(root, { inspect, fetch: false });
      expect(row.skip).toBe(`pinned to v${OLD} (run agent-kit update --ref main in it)`);
      // --ref or --registry on the command line chooses the files, so the pin is not in the way.
      const moved = await planRow(root, { inspect, fetch: false, ignorePinnedRef: true });
      expect(moved.skip).not.toMatch(/pinned/);
    }
  });
});
