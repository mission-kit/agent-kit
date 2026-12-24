import { chmod, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import { assessForgeEmail, FORGE_EMAIL_GH_ARGS, forgeEmailWarningLines } from "./forge-email.js";

describe("assessForgeEmail", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["public\n", "public"],
    ["private\n", "private"],
    ["", "unknown"],
    ["null\n", "unknown"],
    ["someone@example.com\n", "unknown"],
  ])("reads %j as %s", async (stdout, status) => {
    expect(await assessForgeEmail(async () => stdout)).toEqual({ status });
  });

  it("is unknown when gh fails (not logged in, missing scope, timeout)", async () => {
    const report = await assessForgeEmail(async () => {
      throw new Error("HTTP 404");
    });
    expect(report).toEqual({ status: "unknown" });
  });

  it("is unknown when gh is not on PATH", async () => {
    vi.stubEnv("PATH", await makeTempDir("agent-kit-no-gh-"));
    expect(await assessForgeEmail()).toEqual({ status: "unknown" });
  });

  it.skipIf(process.platform === "win32")("runs the gh on PATH", async () => {
    const bin = await makeTempDir("agent-kit-fake-gh-");
    await writeFile(path.join(bin, "gh"), "#!/bin/sh\necho public\n");
    await chmod(path.join(bin, "gh"), 0o755);
    vi.stubEnv("PATH", bin);
    expect(await assessForgeEmail()).toEqual({ status: "public" });
  });

  it("asks gh for the visibility only, never the address", () => {
    expect(FORGE_EMAIL_GH_ARGS.at(-1)).toMatch(/\.visibility$/);
    expect(FORGE_EMAIL_GH_ARGS.join(" ")).not.toMatch(/\.email/);
  });
});

describe("forgeEmailWarningLines", () => {
  it("warns on public only", () => {
    const lines = forgeEmailWarningLines({ status: "public" });
    expect(lines[0]).toMatch(/^forge e-mail: WARN/);
    expect(lines.join("\n")).not.toContain("@");
    expect(forgeEmailWarningLines({ status: "private" })).toEqual([]);
    expect(forgeEmailWarningLines({ status: "unknown" })).toEqual([]);
    expect(forgeEmailWarningLines(undefined)).toEqual([]);
  });
});
