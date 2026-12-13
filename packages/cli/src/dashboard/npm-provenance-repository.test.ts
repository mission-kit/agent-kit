import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(fileURLToPath(import.meta.url), "../../../../..");

/**
 * npm rejects a provenance publish (E422) when package.json `repository.url`
 * does not match the repository named in the provenance bundle. Tag CI publishes
 * from the public repository mission-kit/agent-kit, so every package it publishes
 * must name that repository; a GitHub redirect from the old slug does not count.
 */
describe("npm provenance repository field", () => {
  for (const pkg of ["packages/cli/package.json", "packages/game-engine/package.json"]) {
    it(`${pkg} names the public repository mission-kit/agent-kit`, () => {
      const json = JSON.parse(readFileSync(resolve(repoRoot, pkg), "utf8"));
      expect(json.repository?.url).toBe("git+https://github.com/mission-kit/agent-kit.git");
    });
  }
});
