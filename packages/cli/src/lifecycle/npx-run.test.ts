import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  captureInvokedAs,
  cliCommand,
  INVOKED_AS_ENV,
  invokedBinName,
  isNpxCachePath,
  isNpxRun,
  NPX_CLI_PREFIX,
  npxCliPrefix,
  withoutNpxCachePath,
} from "./npx-run.js";

const NPX_DIST =
  "/home/u/.npm/_npx/0a814296ef51d9ad/node_modules/@dadado/agent-kit-cli/dist/index.js";
const NPX_BIN = "/home/u/.npm/_npx/0a814296ef51d9ad/node_modules/.bin/missionkit";
const GLOBAL_BIN = "/home/u/.npm-global/bin/agent-kit";

describe("isNpxCachePath", () => {
  it("matches a path inside npm's exec cache, either separator", () => {
    expect(isNpxCachePath(NPX_BIN)).toBe(true);
    expect(isNpxCachePath("/tmp/custom-cache/_npx/abc/node_modules/.bin")).toBe(true);
    expect(
      isNpxCachePath("C:\\Users\\u\\AppData\\Local\\npm-cache\\_npx\\abc\\node_modules\\.bin"),
    ).toBe(true);
  });

  it("does not match a global or project install", () => {
    expect(isNpxCachePath(GLOBAL_BIN)).toBe(false);
    expect(isNpxCachePath("/repo/node_modules/.bin/agent-kit")).toBe(false);
    expect(isNpxCachePath("/home/u/my_npx_tools/bin")).toBe(false);
    expect(isNpxCachePath(null)).toBe(false);
    expect(isNpxCachePath("")).toBe(false);
  });
});

describe("isNpxRun", () => {
  it("is true when the running script lives in the npx cache", () => {
    expect(isNpxRun({ argv1: NPX_DIST })).toBe(true);
    expect(isNpxRun({ argv1: NPX_BIN })).toBe(true);
  });

  it("is false for a global CLI, even when npm's npx env hints were inherited", () => {
    // The helper never reads env: npm_lifecycle_event=npx is inherited by children.
    expect(isNpxRun({ argv1: GLOBAL_BIN })).toBe(false);
    expect(isNpxRun({ argv1: undefined })).toBe(false);
  });
});

describe("invokedBinName (usage name)", () => {
  it("names missionkit when the wrapper passes its name", () => {
    expect(invokedBinName({ invokedAs: "missionkit", argv1: NPX_DIST })).toBe("missionkit");
  });

  it("names the bin link in argv[1]", () => {
    expect(invokedBinName({ argv1: NPX_BIN })).toBe("missionkit");
    expect(invokedBinName({ argv1: GLOBAL_BIN })).toBe("agent-kit");
    expect(invokedBinName({ argv1: "C:\\npm\\missionkit.cmd" })).toBe("missionkit");
  });

  it("falls back to agent-kit for a dev run", () => {
    expect(invokedBinName({ argv1: "/repo/packages/cli/src/index.ts" })).toBe("agent-kit");
  });

  it("the wrapper passes its name in env, and the CLI consumes it at startup", async () => {
    const wrapper = await readFile(
      new URL("../../../missionkit/bin.js", import.meta.url),
      "utf8",
    ).catch(() => null);
    if (wrapper !== null) expect(wrapper).toContain(`${INVOKED_AS_ENV}: "missionkit"`);
    const env: NodeJS.ProcessEnv = { [INVOKED_AS_ENV]: "missionkit", PATH: "/usr/bin" };
    expect(captureInvokedAs(env)).toBe("missionkit");
    expect(env[INVOKED_AS_ENV]).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");
  });
});

describe("cliCommand (hint prefix)", () => {
  it("prints the npx form when running from npx", () => {
    expect(cliCommand("update --claude", { invokedAs: "missionkit", argv1: NPX_DIST })).toBe(
      "npx missionkit@latest update --claude",
    );
    expect(NPX_CLI_PREFIX).toBe("npx missionkit@latest");
  });

  it("prints the typed binary otherwise", () => {
    expect(cliCommand("update --claude", { argv1: GLOBAL_BIN })).toBe("agent-kit update --claude");
    expect(cliCommand("doctor", { argv1: "/usr/local/bin/missionkit" })).toBe("missionkit doctor");
  });
});

describe("withoutNpxCachePath", () => {
  it("drops npx cache entries from PATH and keeps the rest in order", () => {
    const env = {
      PATH: ["/c/_npx/ab/node_modules/.bin", "/usr/local/bin", "/usr/bin"].join(":"),
      X: "1",
    };
    const out = withoutNpxCachePath(env, ":");
    expect(out.PATH).toBe("/usr/local/bin:/usr/bin");
    expect(out.X).toBe("1");
    expect(env.PATH).toContain("_npx");
  });
});

describe("npxCliPrefix", () => {
  it("keeps a release candidate on its own channel", () => {
    expect(npxCliPrefix("6.38.1")).toBe("npx missionkit@latest");
    expect(npxCliPrefix("7.0.0-rc.1")).toBe("npx missionkit@next");
  });
});
