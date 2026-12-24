import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { findKitCliOnPath } from "../lifecycle/kit-bin.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { findOnPath } from "../utils/find-on-path.js";
import { readKitEnv } from "../utils/kit-env.js";
import { AGENT_KIT_BIN_ENV, engineEntry, pinAgentKitCli, shimScript } from "./cli-pin.js";

describe("CLI pin (ADR 2026-12-19 worker inheritance point 2)", () => {
  afterEach(() => {
    delete process.env[AGENT_KIT_BIN_ENV];
  });

  it("engineEntry is the index.js beside a bundled chunk, never the chunk; a source .ts run has none", async () => {
    const dir = await makeTempDir("agent-kit-pin-entry-");
    const js = path.join(dir, "index.js");
    writeFileSync(js, "");
    writeFileSync(path.join(dir, "chunk-ABC123.js"), "");
    expect(engineEntry(pathToFileURL(path.join(dir, "chunk-ABC123.js")).href)).toBe(js);
    expect(engineEntry(pathToFileURL(js).href)).toBe(js);
    expect(engineEntry(pathToFileURL(path.join(dir, "dispatch.ts")).href)).toBeNull();
    const bare = await makeTempDir("agent-kit-pin-entry-bare-");
    writeFileSync(path.join(bare, "chunk-ABC123.js"), "");
    expect(engineEntry(pathToFileURL(path.join(bare, "chunk-ABC123.js")).href)).toBeNull();
  });

  it("puts a shim first on PATH, exports AGENT_KIT_BIN, runs the engine and cleans up", async () => {
    const tmpRoot = await makeTempDir("agent-kit-pin-");
    const entry = path.join(tmpRoot, "it's engine.mjs");
    writeFileSync(entry, "console.log(JSON.stringify(process.argv.slice(2)));\n");
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    const pin = pinAgentKitCli({ entry, tmpRoot, env, platform: "linux" });
    expect(pin.bin).not.toBeNull();
    const bin = pin.bin as string;
    expect(env.PATH).toBe(`${path.dirname(bin)}${path.delimiter}/usr/bin`);
    expect(env[AGENT_KIT_BIN_ENV]).toBe(bin);
    expect(statSync(path.dirname(bin)).mode & 0o777).toBe(0o700);
    // Both names run this node on the entry with the arguments untouched, so neither
    // reaches another version.
    for (const name of ["missionkit", "agent-kit"]) {
      const shim = path.join(path.dirname(bin), name);
      expect(readFileSync(shim, "utf8")).toBe(shimScript(process.execPath, entry));
      const out = spawnSync(name, ["queue", "lease", "a b"], { encoding: "utf8", env });
      expect(out.status).toBe(0);
      expect(JSON.parse(out.stdout)).toEqual(["queue", "lease", "a b"]);
    }
    expect(await findKitCliOnPath((name) => findOnPath(name, { env }))).toBe(
      path.join(path.dirname(bin), "missionkit"),
    );
    pin.release();
    pin.release();
    expect(env.PATH).toBe("/usr/bin");
    expect(env[AGENT_KIT_BIN_ENV]).toBeUndefined();
    expect(existsSync(path.dirname(bin))).toBe(false);
  });

  it("restores a previous AGENT_KIT_BIN", async () => {
    const tmpRoot = await makeTempDir("agent-kit-pin-prev-");
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", [AGENT_KIT_BIN_ENV]: "/old/agent-kit" };
    const pin = pinAgentKitCli({ entry: "/engine/index.js", tmpRoot, env, platform: "linux" });
    pin.release();
    expect(env[AGENT_KIT_BIN_ENV]).toBe("/old/agent-kit");
  });

  it("wins over an inherited MISSIONKIT_BIN, and restores it", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", MISSIONKIT_BIN: "/outside/agent-kit" };
    const pin = pinAgentKitCli({ entry: "/engine/index.js", env, platform: "linux" });
    expect(readKitEnv("BIN", env)).toBe(pin.bin);
    pin.release();
    expect(env).toEqual({ PATH: "/usr/bin", MISSIONKIT_BIN: "/outside/agent-kit" });
  });

  it("skips Windows with one note, and a source run silently", () => {
    const env: NodeJS.ProcessEnv = { PATH: "C:\\bin" };
    const win = pinAgentKitCli({ entry: "C:\\engine\\index.js", env, platform: "win32" });
    expect(win.bin).toBeNull();
    expect(win.note).toMatch(/skipped on Windows/);
    expect(env.PATH).toBe("C:\\bin");
    const src = pinAgentKitCli({ entry: null, env, platform: "linux" });
    expect(src).toMatchObject({ bin: null, note: null });
    expect(env[AGENT_KIT_BIN_ENV]).toBeUndefined();
  });
});
