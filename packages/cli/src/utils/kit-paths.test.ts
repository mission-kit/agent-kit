import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { kitLayout } from "../../../../dashboard/lib/kit-paths.mjs";
import { resolveRunnerStateDir } from "../../../../dashboard/lib/run-logs.mjs";
import { makeTempDir } from "../test-support/temp-dir.js";
import {
  ensureLoopLogsDir,
  HANDOFF_REL,
  KIT_PATHS,
  KIT_SOURCE_PATHS,
  resolveStateDir,
  runnerStatePaths,
  STATE_ROOT_ENV,
} from "./kit-paths.js";

describe("kit paths", () => {
  it("keeps the HANDOFF literal stable (POSIX)", () => {
    expect(HANDOFF_REL).toBe(".cursor/HANDOFF.md");
    expect(HANDOFF_REL.includes("\\")).toBe(false);
  });

  it("keeps the source and target roots apart", () => {
    const { KIT_SOURCE_PATHS: source, KIT_PATHS: target } = kitLayout({ source: "s", target: "t" });
    expect(Object.values(source).filter((p) => !p.startsWith("s/"))).toEqual([]);
    const targets = Object.values(target).flatMap((group) => Object.values<string>({ ...group }));
    expect(targets.filter((p) => !p.startsWith("t/"))).toEqual([]);
    expect(new Set(targets).size).toBe(targets.length);
  });

  it("declares every path key in kit-paths.d.mts", async () => {
    const types = await readFile(
      new URL("../../../../dashboard/lib/kit-paths.d.mts", import.meta.url),
      "utf8",
    );
    const declared = (name: string) =>
      [
        ...(types.split(`interface ${name} {`)[1]?.split("}")[0] ?? "").matchAll(/readonly (\w+)/g),
      ].map((m) => m[1]);
    expect(declared("KitShippedPaths")).toEqual(Object.keys(KIT_SOURCE_PATHS));
    expect(declared("KitShippedPaths")).toEqual(Object.keys(KIT_PATHS.kit));
    expect(declared("KitContractPaths")).toEqual(Object.keys(KIT_PATHS.contract));
    expect(declared("KitLocalPaths")).toEqual(Object.keys(KIT_PATHS.local));
  });
});

describe("runner state root (AGENT_KIT_STATE_ROOT)", () => {
  it("defaults to .cursor, accepts .agent-kit, rejects anything else", () => {
    expect(resolveStateDir({})).toEqual({ stateDir: ".cursor" });
    expect(resolveStateDir({ [STATE_ROOT_ENV]: ".agent-kit" })).toEqual({ stateDir: ".agent-kit" });
    expect(resolveStateDir({ MISSIONKIT_STATE_ROOT: ".agent-kit" })).toEqual({
      stateDir: ".agent-kit",
    });
    expect(resolveStateDir({ [STATE_ROOT_ENV]: ".agent-kit/" })).toEqual({
      stateDir: ".agent-kit",
    });
    expect(resolveStateDir({ [STATE_ROOT_ENV]: "../elsewhere" })).toEqual({
      stateDir: ".cursor",
      invalid: "../elsewhere",
    });
    const paths = runnerStatePaths("/repo", { [STATE_ROOT_ENV]: ".agent-kit" });
    expect(paths.loopLogsDir).toBe(path.join("/repo", ".agent-kit", "loop-logs"));
    expect(paths.stopFile).toBe(path.join("/repo", ".agent-kit", "loop.stop"));
  });

  it("the dashboard mirror resolves the same dir for every input", () => {
    for (const value of [undefined, "", ".cursor", ".agent-kit", ".agent-kit/", "x", "/abs"]) {
      for (const name of [STATE_ROOT_ENV, "MISSIONKIT_STATE_ROOT"]) {
        const env = value === undefined ? {} : { [name]: value };
        expect(resolveRunnerStateDir(env)).toBe(resolveStateDir(env).stateDir);
      }
    }
  });

  it("the loop-logs dir ignores itself under every state dir so logs never reach a commit", async () => {
    const root = await makeTempDir("ak-state-root-");
    const alt = runnerStatePaths(root, { [STATE_ROOT_ENV]: ".agent-kit" });
    await ensureLoopLogsDir(alt);
    expect(await readFile(path.join(alt.loopLogsDir, ".gitignore"), "utf8")).toBe("*\n");
    await ensureLoopLogsDir(alt); // idempotent
    expect(await readFile(path.join(alt.loopLogsDir, ".gitignore"), "utf8")).toBe("*\n");
    // `.cursor` too: a consumer .gitignore may not list `.cursor/loop-logs/`.
    const def = runnerStatePaths(root, {});
    await ensureLoopLogsDir(def);
    expect(await readFile(path.join(def.loopLogsDir, ".gitignore"), "utf8")).toBe("*\n");
  });
});
