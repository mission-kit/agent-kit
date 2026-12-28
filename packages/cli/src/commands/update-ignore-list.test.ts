import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KIT_VERSION } from "../lifecycle/version.js";
import { KIT_OWNED_IGNORE_PATTERNS } from "../scanner/detect-repository.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { applyUpdateAtRoot } from "./update.js";

const HEALTH = ".cursor/context/install-health.json";

vi.mock("../lifecycle/sync.js", () => ({
  syncFromManifest: vi.fn(async () => ({
    written: [],
    removed: [],
    collisions: [],
    skippedProtected: [],
    missing: [],
    unchanged: [],
    preservedCustomized: [],
    skippedSymlink: [],
  })),
}));

async function makeRepo(gitignore: string | null, manifest: Record<string, unknown> = {}) {
  const root = await makeTempDir("ak-ignore-repo-");
  await mkdir(path.join(root, ".cursor"), { recursive: true });
  await writeFile(
    path.join(root, ".cursor", "agent-kit.json"),
    JSON.stringify({ schemaVersion: 1, version: "6.0.0", ...manifest }),
    "utf8",
  );
  if (gitignore !== null) await writeFile(path.join(root, ".gitignore"), gitignore, "utf8");
  return root;
}

async function update(root: string) {
  const kit = await makeTempDir("ak-ignore-kit-");
  await mkdir(path.join(kit, "registry"), { recursive: true });
  await writeFile(path.join(kit, "registry", "registry.json"), "{}\n", "utf8");
  await writeFile(path.join(kit, "package.json"), JSON.stringify({ version: KIT_VERSION }), "utf8");
  const result = await applyUpdateAtRoot(root, { registry: kit, claude: false, qwen: false });
  if (result.status !== "applied") throw new Error(`update ${result.status}`);
  return result;
}

const read = (root: string) => readFile(path.join(root, ".gitignore"), "utf8");

describe("update and the kit's ignore list", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("adds the missing line once, prints it and keeps the user's lines", async () => {
    const others = KIT_OWNED_IGNORE_PATTERNS.filter((line) => line !== HEALTH);
    const before = `# mine\nnode_modules\n${others.join("\n")}\n*.log`;
    const root = await makeRepo(before);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const result = await update(root);

    expect(await read(root)).toBe(`${before}\n${HEALTH}\n`);
    expect(result.ignoreLines).toEqual([HEALTH]);
    const printed = log.mock.calls.map((parts) => parts.join(" ")).join("\n");
    expect(printed).toContain(".gitignore: added 1 line");
    expect(printed).toContain(HEALTH);
  });

  it("changes nothing on a second update", async () => {
    const root = await makeRepo("node_modules\n");
    await update(root);
    const first = await read(root);
    const second = await update(root);
    expect(second.ignoreLines).toEqual([]);
    expect(await read(root)).toBe(first);
  });

  it("creates the file when there is none, as install does", async () => {
    const root = await makeRepo(null);
    await update(root);
    expect(await read(root)).toBe(`${KIT_OWNED_IGNORE_PATTERNS.join("\n")}\n`);
  });

  it("leaves a .gitignore that the manifest protects", async () => {
    const root = await makeRepo("node_modules\n", { protected: [".gitignore"] });
    const result = await update(root);
    expect(result.ignoreLines).toEqual([]);
    expect(await read(root)).toBe("node_modules\n");
  });
});
