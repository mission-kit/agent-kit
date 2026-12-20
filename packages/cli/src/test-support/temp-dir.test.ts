import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeTempDir, makeTempDirSync, registeredTempDirs, removeTempDirs } from "./temp-dir.js";

describe("test temp dirs", () => {
  it("creates prefixed dirs under os.tmpdir() and removes only the registered paths", async () => {
    const a = makeTempDirSync("ak-temp-dir-a-");
    const b = await makeTempDir("ak-temp-dir-b-");
    const c = makeTempDirSync("ak-temp-dir-c-");
    expect(path.dirname(a)).toBe(tmpdir());
    expect(path.basename(a)).toMatch(/^ak-temp-dir-a-/);
    expect(path.basename(b)).toMatch(/^ak-temp-dir-b-/);
    mkdirSync(path.join(a, "nested", "deep"), { recursive: true });
    writeFileSync(path.join(a, "nested", "deep", "file.txt"), "x");
    expect(registeredTempDirs()).toEqual(expect.arrayContaining([a, b, c]));

    // A dir that is not registered (here: a sibling with the same prefix) survives.
    const outside = `${a}-sibling`;
    mkdirSync(outside);
    try {
      removeTempDirs();
      expect(existsSync(a)).toBe(false);
      expect(existsSync(b)).toBe(false);
      expect(existsSync(c)).toBe(false);
      expect(existsSync(outside)).toBe(true);
      expect(registeredTempDirs()).toEqual([]);
    } finally {
      removeTempDirs();
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("tolerates a registered dir that the test already removed", () => {
    const dir = makeTempDirSync("ak-temp-dir-gone-");
    rmSync(dir, { recursive: true, force: true });
    expect(() => removeTempDirs()).not.toThrow();
  });
});
