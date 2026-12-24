import { chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import { extractDistIndexFromBinScript, readBinVersion } from "./env-checks.js";

const PNPM_SHIM = `#!/bin/sh
basedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")
exec node  "$basedir/../../Documents/Git/agent-kit/packages/cli/dist/index.js" "$@"
`;

describe("extractDistIndexFromBinScript", () => {
  it("reads the factory pnpm shim target", () => {
    const hits = extractDistIndexFromBinScript(PNPM_SHIM);
    expect(hits.some((item) => item.includes("packages/cli/dist/index.js"))).toBe(true);
  });

  it("keeps the @scope segment in an npm global shim", () => {
    const hits = extractDistIndexFromBinScript(
      'exec node "$basedir/../lib/node_modules/@dadado/agent-kit-cli/dist/index.js" "$@"',
    );
    expect(hits.some((item) => item.includes("@dadado/agent-kit-cli/dist/index.js"))).toBe(true);
  });
});

describe("readBinVersion", () => {
  let tmpDir: string;

  afterEach(async () => {
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  it("resolves version from a shim that points at dist/index.js", async () => {
    tmpDir = await makeTempDir("agent-kit-binver-");
    const pkgDir = path.join(tmpDir, "packages", "cli");
    await mkdir(path.join(pkgDir, "dist"), { recursive: true });
    await writeFile(path.join(pkgDir, "package.json"), JSON.stringify({ version: "5.8.0" }));
    await writeFile(path.join(pkgDir, "dist", "index.js"), "export {}\n");
    const binDir = path.join(tmpDir, "pnpm");
    await mkdir(binDir, { recursive: true });
    const binPath = path.join(binDir, "agent-kit");
    const rel = path.relative(binDir, path.join(pkgDir, "dist", "index.js"));
    await writeFile(binPath, `#!/bin/sh\nexec node "$basedir/${rel}" "$@"\n`);
    await chmod(binPath, 0o755);
    expect(await readBinVersion(binPath)).toBe("5.8.0");
  });

  /** Package dir with a bundle well past the shim size cap, plus a read spy. */
  async function bundleLayout(pkgDir: string, version: string) {
    await mkdir(path.join(pkgDir, "dist"), { recursive: true });
    await writeFile(path.join(pkgDir, "package.json"), JSON.stringify({ version }));
    await writeFile(path.join(pkgDir, "dist", "index.js"), `// ${"x".repeat(64 * 1024)}\n`);
    const reads: string[] = [];
    const readFileImpl = async (filePath: string) => {
      reads.push(filePath);
      return readFile(filePath, "utf8");
    };
    return { reads, readFileImpl };
  }

  it("follows a local node_modules/.bin symlink to the package without reading the bundle", async () => {
    tmpDir = await makeTempDir("agent-kit-binver-");
    const nm = path.join(tmpDir, "node_modules");
    const pkgDir = path.join(nm, "@dadado", "agent-kit-cli");
    const { reads, readFileImpl } = await bundleLayout(pkgDir, "6.1.0");
    await mkdir(path.join(nm, ".bin"), { recursive: true });
    const binPath = path.join(nm, ".bin", "agent-kit");
    await symlink(path.join("..", "@dadado", "agent-kit-cli", "dist", "index.js"), binPath);
    expect(await readBinVersion(binPath, { readFileImpl })).toBe("6.1.0");
    expect(reads).toHaveLength(1);
    expect(reads[0]?.endsWith("package.json")).toBe(true);
  });

  it("reads the CLI version behind the missionkit wrapper: linked, hoisted and pnpm shim", async () => {
    tmpDir = await makeTempDir("agent-kit-binver-");
    const lib = path.join(tmpDir, "lib", "node_modules");
    const wrapper = path.join(lib, "missionkit");
    const binDir = path.join(tmpDir, "bin");
    await mkdir(wrapper, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await writeFile(path.join(wrapper, "bin.js"), "#!/usr/bin/env node\n");
    // The wrapper's own version is not the answer: 0.1.x runs whatever 6.x it was given.
    await writeFile(path.join(wrapper, "package.json"), JSON.stringify({ version: "0.1.1" }));
    const linked = path.join(binDir, "missionkit");
    await symlink(path.join(wrapper, "bin.js"), linked);
    const shim = path.join(binDir, "shim");
    await writeFile(
      shim,
      '#!/bin/sh\nexec node "$basedir/../lib/node_modules/missionkit/bin.js" "$@"\n',
    );
    expect(await readBinVersion(linked)).toBeNull();

    await bundleLayout(path.join(wrapper, "node_modules", "@dadado", "agent-kit-cli"), "6.33.0");
    expect(await readBinVersion(linked)).toBe("6.33.0");
    expect(await readBinVersion(shim)).toBe("6.33.0");
    await rm(path.join(wrapper, "node_modules"), { recursive: true });
    await bundleLayout(path.join(lib, "@dadado", "agent-kit-cli"), "6.34.0");
    expect(await readBinVersion(linked)).toBe("6.34.0");
  });

  it("follows a global-style bin symlink without reading the bundle", async () => {
    tmpDir = await makeTempDir("agent-kit-binver-");
    const pkgDir = path.join(tmpDir, "lib", "node_modules", "@dadado", "agent-kit-cli");
    const { reads, readFileImpl } = await bundleLayout(pkgDir, "6.2.0");
    await mkdir(path.join(tmpDir, "bin"), { recursive: true });
    const binPath = path.join(tmpDir, "bin", "agent-kit");
    await symlink(
      path.join("..", "lib", "node_modules", "@dadado", "agent-kit-cli", "dist", "index.js"),
      binPath,
    );
    expect(await readBinVersion(binPath, { readFileImpl })).toBe("6.2.0");
    expect(reads.some((item) => item.endsWith("index.js") || item === binPath)).toBe(false);
  });
});
