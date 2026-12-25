import { defineCommand } from "citty";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_HELP_GROUPS, renderGroupedRootHelp } from "./help-groups.js";
import {
  HELMET_ACCENT,
  HELMET_FILL,
  HELMET_OUTLINE,
  hasCliSubcommand,
  renderHelmetAscii,
  renderWelcomeScreen,
  shouldUseWelcomeColor,
} from "./screen.js";
import { KIT_TIPS } from "./visual-kit.js";

const NPX_INVOCATION = {
  invokedAs: "missionkit",
  argv1: "/home/u/.npm/_npx/0a81/node_modules/@dadado/agent-kit-cli/dist/index.js",
};

/** One version per tip: the footer tip index is the version's char-code sum. */
function versionsForEveryTip(): string[] {
  const byTip = new Map<number, string>();
  for (let patch = 0; patch < 100 && byTip.size < KIT_TIPS.length; patch++) {
    const version = `0.0.${patch}`;
    const sum = [...version].reduce((n, c) => n + c.charCodeAt(0), 0);
    if (!byTip.has(sum % KIT_TIPS.length)) byTip.set(sum % KIT_TIPS.length, version);
  }
  expect(byTip.size).toBe(KIT_TIPS.length);
  return [...byTip.values()];
}

function clearEnv(key: string): void {
  Reflect.deleteProperty(process.env, key);
}

function setEnv(key: string, value: string | undefined): void {
  if (value === undefined) clearEnv(key);
  else process.env[key] = value;
}

describe("welcome color gate", () => {
  const prev = {
    NO_COLOR: process.env.NO_COLOR,
    CI: process.env.CI,
    FORCE_COLOR: process.env.FORCE_COLOR,
    NODE_DISABLE_COLORS: process.env.NODE_DISABLE_COLORS,
  };

  afterEach(() => {
    for (const [k, v] of Object.entries(prev)) {
      setEnv(k, v);
    }
  });

  it("disables color when NO_COLOR is set", () => {
    setEnv("NO_COLOR", "1");
    clearEnv("CI");
    clearEnv("FORCE_COLOR");
    expect(shouldUseWelcomeColor({ stdoutIsTTY: true, color: undefined })).toBe(false);
  });

  it("disables color in CI even on TTY", () => {
    clearEnv("NO_COLOR");
    setEnv("CI", "true");
    expect(shouldUseWelcomeColor({ stdoutIsTTY: true })).toBe(false);
  });

  it("treats any non-empty CI as CI", () => {
    clearEnv("NO_COLOR");
    setEnv("CI", "yes");
    expect(shouldUseWelcomeColor({ stdoutIsTTY: true })).toBe(false);
  });

  it("disables color when stdout is not a TTY", () => {
    clearEnv("NO_COLOR");
    clearEnv("CI");
    clearEnv("FORCE_COLOR");
    expect(shouldUseWelcomeColor({ stdoutIsTTY: false })).toBe(false);
  });

  it("allows color on TTY when env permits", () => {
    clearEnv("NO_COLOR");
    clearEnv("CI");
    clearEnv("FORCE_COLOR");
    clearEnv("NODE_DISABLE_COLORS");
    expect(shouldUseWelcomeColor({ stdoutIsTTY: true })).toBe(true);
  });
});

describe("renderWelcomeScreen", () => {
  it("prints Mission Kit chrome and agent-kit technical ids (plain)", () => {
    const out = renderWelcomeScreen({ version: "9.9.9", color: false });
    expect(out).toContain("Mission Kit");
    expect(out).toContain("agent-kit v9.9.9");
    expect(out).toContain("@dadado/agent-kit-cli");
    expect(out).toContain("agent-kit doctor");
    expect(out).toContain("agent-kit dashboard");
    expect(out).toContain("agent-kit run-plan-all");
    expect(out).toContain("Cursor chat: /run-plan-all");
    expect(out).toContain("you confirm every gate");
    expect(out.includes("\u001b")).toBe(false);
    expect(out).toMatch(
      /Try agent-kit doctor|HITL Ask UI|never promotes|Mission Control is the dashboard|NO_COLOR and CI|groups SETUP/,
    );
  });

  it("includes helmet ASCII frame lines", () => {
    const helmet = renderHelmetAscii(false);
    expect(helmet).toContain(".-'");
    expect(helmet.split("\n").length).toBeGreaterThanOrEqual(8);
  });

  it("exports brand token hex constants", () => {
    expect(HELMET_OUTLINE).toMatch(/^#/);
    expect(HELMET_FILL).toBe("#0C8DEB");
    expect(HELMET_ACCENT).toBe("#00D0E7");
  });

  it("applies HELMET_OUTLINE trueColor to outline lines in colored helmet", () => {
    const [r, g, b] = [
      Number.parseInt(HELMET_OUTLINE.slice(1, 3), 16),
      Number.parseInt(HELMET_OUTLINE.slice(3, 5), 16),
      Number.parseInt(HELMET_OUTLINE.slice(5, 7), 16),
    ];
    const seq = `\u001b[38;2;${r};${g};${b}m`;
    const colored = renderHelmetAscii(true);
    expect(colored).toContain(seq);
    expect(colored.split("\n")[0]).toContain(seq);
  });
});

describe("renderWelcomeScreen under npx", () => {
  it("prints npx hints instead of a bare agent-kit", () => {
    const text = renderWelcomeScreen({
      color: false,
      invocation: {
        invokedAs: "missionkit",
        argv1: "/home/u/.npm/_npx/0a81/node_modules/@dadado/agent-kit-cli/dist/index.js",
      },
    });
    expect(text).toContain("npx missionkit@latest doctor");
    expect(text).toContain("missionkit v");
    expect(text).not.toMatch(/(^|\s)agent-kit (--help|doctor|run-plan-all)/m);
  });

  it("names the npx command in the footer tip for every tip", () => {
    for (const version of ["6.36.0", ...versionsForEveryTip()]) {
      const text = renderWelcomeScreen({ version, color: false, invocation: NPX_INVOCATION });
      expect(text, version).not.toMatch(/(^|\s)agent-kit\s/m);
    }
  });
});

describe("renderGroupedRootHelp: invoked binary and npx", () => {
  const cmd = defineCommand({
    meta: { name: "missionkit", version: "1.2.3", description: "test" },
    subCommands: {
      init: defineCommand({ meta: { name: "init", description: "Init help" } }),
    },
  });

  it("usage names the binary the root command was given", async () => {
    const text = await renderGroupedRootHelp(cmd, { argv1: "/usr/bin/missionkit" });
    expect(text).toContain("`missionkit <command> [OPTIONS]`");
    expect(text).not.toContain("`agent-kit <command>");
    expect(text).toContain("`missionkit run-plan-all`");
  });

  it("hints print the npx form when running from npx", async () => {
    const text = await renderGroupedRootHelp(cmd, {
      invokedAs: "missionkit",
      argv1: "/home/u/.npm/_npx/0a81/node_modules/@dadado/agent-kit-cli/dist/index.js",
    });
    expect(text).toContain("`npx missionkit@latest <command> --help`");
    expect(text).toContain("`npx missionkit@latest run-plan-all`");
    expect(text).not.toMatch(/`agent-kit /);
  });

  it("names the npx command in the closing tip for every tip", async () => {
    for (const version of versionsForEveryTip()) {
      const versioned = defineCommand({
        meta: { name: "missionkit", version, description: "test" },
        subCommands: { init: defineCommand({ meta: { name: "init", description: "Init help" } }) },
      });
      const text = await renderGroupedRootHelp(versioned, NPX_INVOCATION);
      expect(text, version).not.toMatch(/(^|\s)agent-kit\s/m);
    }
  });
});

describe("renderGroupedRootHelp", () => {
  it("groups SETUP / MISSION / DASHBOARD / INTEGRITY", async () => {
    const cmd = defineCommand({
      meta: {
        name: "agent-kit",
        version: "1.2.3",
        description: "test",
      },
      subCommands: {
        init: defineCommand({ meta: { name: "init", description: "Init help" } }),
        handoff: defineCommand({ meta: { name: "handoff", description: "Handoff help" } }),
        dashboard: defineCommand({ meta: { name: "dashboard", description: "Dash help" } }),
        monitors: defineCommand({ meta: { name: "monitors", description: "Monitors help" } }),
        validate: defineCommand({ meta: { name: "validate", description: "Val help" } }),
        "run-plan-all": defineCommand({
          meta: { name: "run-plan-all", description: "Queue help" },
        }),
      },
    });
    const text = await renderGroupedRootHelp(cmd);
    expect(text).toContain("START HERE");
    expect(text).toContain("SETUP");
    expect(text).toContain("MISSION");
    expect(text).toContain("DASHBOARD");
    expect(text).toContain("INTEGRITY");
    expect(text).toContain("init");
    expect(text).toContain("Ask questions is Cursor-only");
    expect(text).toContain("agent-kit run-plan-all");
    expect(text).toContain("agent-kit run");
    expect(text).toContain("`/git-prod` stays operator-gated");
    expect(text).toMatch(
      /Try agent-kit doctor|HITL Ask UI|never promotes|Mission Control is the dashboard|NO_COLOR and CI|groups SETUP/,
    );
    expect(CLI_HELP_GROUPS.find((g) => g.id === "mission")?.commands).toEqual([
      "handoff",
      "plan-index",
      "run",
      "run-plan",
      "run-plan-all",
      "launch",
      "queue",
      "claim",
      "chat",
      "owner",
      "worktree",
      "promote",
      "countdown",
      "ground-control",
      "conflicts",
    ]);
    for (const g of CLI_HELP_GROUPS) {
      expect(g.commands.length).toBeGreaterThan(0);
    }
  });

  it("resolves lazy subcommand loaders so every group and command is listed", async () => {
    // index.ts registers `() => import(...)` resolvers; help must still list all of them.
    const names = CLI_HELP_GROUPS.flatMap((g) => g.commands);
    const subCommands = Object.fromEntries(
      names.map((n) => [
        n,
        () => Promise.resolve(defineCommand({ meta: { name: n, description: `${n} lazy help` } })),
      ]),
    );
    const cmd = defineCommand({ meta: { name: "agent-kit", version: "1.2.3" }, subCommands });
    const text = await renderGroupedRootHelp(cmd, undefined, { factory: true });
    for (const g of CLI_HELP_GROUPS) expect(text).toContain(g.title);
    for (const n of names) expect(text).toContain(`${n} lazy help`);
  });

  it("lists first-use commands first and hides factory-only commands outside the factory", async () => {
    const names = CLI_HELP_GROUPS.flatMap((g) => g.commands);
    const subCommands = Object.fromEntries(
      names.map((n) => [n, defineCommand({ meta: { name: n, description: `${n} help` } })]),
    );
    const cmd = defineCommand({ meta: { name: "agent-kit", version: "1.2.3" }, subCommands });
    const consumer = await renderGroupedRootHelp(cmd);
    const firstGroup = consumer.split("\n").find((line) => /^[A-Z]/.test(line) && line !== "USAGE");
    expect(consumer.indexOf("START HERE")).toBeLessThan(consumer.indexOf("SETUP"));
    expect(consumer.indexOf("  install")).toBeLessThan(consumer.indexOf("  handoff"));
    expect(firstGroup).not.toBe("SETUP");
    expect(consumer).not.toContain("public-inbound-radar");
    expect(consumer).not.toContain("FACTORY");
    // Hidden from help, not from the command table: no OTHER fallback row either.
    expect(consumer).not.toContain("OTHER");
    const factory = await renderGroupedRootHelp(cmd, undefined, { factory: true });
    expect(factory).toContain("public-inbound-radar");
  });

  it("explains confirmations in plain words instead of layer jargon", async () => {
    const cmd = defineCommand({
      meta: { name: "agent-kit", version: "1.2.3" },
      subCommands: { install: defineCommand({ meta: { name: "install", description: "x" } }) },
    });
    const text = await renderGroupedRootHelp(cmd);
    expect(text).toContain("confirmation questions come as numbered lists");
    expect(text).not.toMatch(/\bL[0-3]\b/);
  });
});

describe("hasCliSubcommand", () => {
  it("treats bare invoke and flag-only argv as welcome paths", () => {
    expect(hasCliSubcommand([])).toBe(false);
    expect(hasCliSubcommand(["--help"])).toBe(false);
    expect(hasCliSubcommand(["--version"])).toBe(false);
    expect(hasCliSubcommand(["--nope"])).toBe(false);
  });

  it("detects a subcommand token", () => {
    expect(hasCliSubcommand(["status"])).toBe(true);
    expect(hasCliSubcommand(["doctor", "--help"])).toBe(true);
  });
});
