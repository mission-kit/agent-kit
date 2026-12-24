import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { readKitEnv, writeKitEnv } from "./kit-env.js";

describe("readKitEnv", () => {
  it("prefers the new name, falls back to the old one, and lets an empty new name win", () => {
    expect(readKitEnv("X", { MISSIONKIT_X: "new", AGENT_KIT_X: "old" })).toBe("new");
    expect(readKitEnv("X", { AGENT_KIT_X: "old" })).toBe("old");
    expect(readKitEnv("X", { MISSIONKIT_X: "", AGENT_KIT_X: "old" })).toBe("");
    expect(readKitEnv("X", { X: "bare" })).toBeUndefined();
  });

  it("prints nothing in 6.x when the value comes from the old name", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(readKitEnv("X", { AGENT_KIT_X: "old" })).toBe("old");
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  });

  it("with the 7.0 switch on, prints one line per process, and only for an old name", () => {
    const lines: string[] = [];
    const options = { notice: true, write: (line: string) => lines.push(line) };
    readKitEnv("X", { MISSIONKIT_X: "new", AGENT_KIT_X: "old" }, options);
    expect(lines).toEqual([]);
    readKitEnv("X", { AGENT_KIT_X: "old" }, options);
    readKitEnv("Y", { AGENT_KIT_Y: "old" }, options);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("set MISSIONKIT_X instead");
  });
});

describe("writeKitEnv", () => {
  it("wins over an inherited value of either name, and restores both", () => {
    for (const inherited of [
      {},
      { AGENT_KIT_X: "old" },
      { MISSIONKIT_X: "new" },
      { MISSIONKIT_X: "", AGENT_KIT_X: "old" },
      { MISSIONKIT_X: "new", AGENT_KIT_X: "old" },
    ]) {
      const env: NodeJS.ProcessEnv = { KEEP: "1", ...inherited };
      const restore = writeKitEnv({ X: "parent" }, env);
      expect(readKitEnv("X", env)).toBe("parent");
      expect(env.AGENT_KIT_X).toBe("parent");
      restore();
      expect(env).toEqual({ KEEP: "1", ...inherited });
    }
  });

  it("clears both names for an undefined value, and leaves other variables alone", () => {
    const env: NodeJS.ProcessEnv = { MISSIONKIT_X: "new", AGENT_KIT_X: "old", AGENT_KIT_Y: "y" };
    const restore = writeKitEnv({ X: undefined }, env);
    expect(env).toEqual({ AGENT_KIT_Y: "y" });
    restore();
    expect(env).toEqual({ MISSIONKIT_X: "new", AGENT_KIT_X: "old", AGENT_KIT_Y: "y" });
  });

  it("reaches a child that knows only the old name, and a change made there is not hidden", () => {
    const env: NodeJS.ProcessEnv = { ...process.env, MISSIONKIT_X: "outside" };
    writeKitEnv({ X: "parent" }, env);
    const sh = (script: string) => spawnSync("sh", ["-c", script], { env, encoding: "utf8" });
    expect(sh('printf %s "$AGENT_KIT_X"').stdout).toBe("parent");
    // An older CLI in between sets only the old name: what it starts reads its value.
    const grandchild = `"${process.execPath}" -p 'process.env.MISSIONKIT_X ?? process.env.AGENT_KIT_X'`;
    expect(sh(`AGENT_KIT_X=between ${grandchild}`).stdout.trim()).toBe("between");
  });

  it("process.env never receives the text undefined", () => {
    const restore = writeKitEnv({ WRITE_TEST: "1" });
    expect(process.env.AGENT_KIT_WRITE_TEST).toBe("1");
    restore();
    expect("AGENT_KIT_WRITE_TEST" in process.env).toBe(false);
    expect("MISSIONKIT_WRITE_TEST" in process.env).toBe(false);
  });
});
