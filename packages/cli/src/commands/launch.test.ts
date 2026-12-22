import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CLAUDE_NESTED_SESSION_KEYS } from "../plan-loop/backends.js";
import { CLAUDE_LAUNCH_MIN_VERSION } from "../plan-loop/vendor-cli-pins.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import { CLI_HELP_GROUPS } from "../welcome/help-groups.js";
import {
  buildCodexLaunchArgv,
  buildGrokLaunchArgv,
  buildLaunchArgv,
  buildPiLaunchArgv,
  checkLaunchVersion,
  grokLaunchError,
  interactiveSlashPointer,
  LAUNCH_CAPABILITIES,
  launchChildEnv,
  missingCapabilitiesLine,
  normalizePlanArg,
  parseLaunchHarness,
  pointerLaunchPrompt,
  prepareHarnessLaunch,
  resolveLaunchTarget,
  resolvePiLaunchPrompt,
  shellQuoteArg,
  slashSourcePath,
} from "./launch.js";
import type { PiRunner } from "./pi.js";

const HANDOFF = "# Handoff\n- **Plan:** `my-plan-2026-12-05.plan.md`\n- **Mode:** idle\n";
const exists = (files: string[]) => (file: string) => files.includes(file);

describe("buildLaunchArgv", () => {
  it("names the session and the Remote Control entry after the label, then types the slash", () => {
    expect(buildLaunchArgv({ label: "my-plan-2026-12-05", slash: "/run-plan" })).toEqual([
      "--name",
      "my-plan-2026-12-05",
      "--remote-control",
      "my-plan-2026-12-05",
      "/run-plan",
    ]);
  });

  it("keeps a label with spaces as one argv element", () => {
    expect(buildLaunchArgv({ label: "run-plan-all repo", slash: "/run-plan-all" })).toEqual([
      "--name",
      "run-plan-all repo",
      "--remote-control",
      "run-plan-all repo",
      "/run-plan-all",
    ]);
  });
});

describe("resolveLaunchTarget", () => {
  const base = { handoff: HANDOFF, root: "/work/repo", all: false };

  it("defaults to the HANDOFF Plan field, labelled by its stem", () => {
    const r = resolveLaunchTarget({ ...base, planExists: exists(["my-plan-2026-12-05.plan.md"]) });
    expect(r).toEqual({
      ok: true,
      target: {
        label: "my-plan-2026-12-05",
        slash: "/run-plan",
        plan: "my-plan-2026-12-05.plan.md",
      },
    });
  });

  it("accepts the active plan by stem, basename or path", () => {
    for (const plan of [
      "my-plan-2026-12-05",
      "my-plan-2026-12-05.plan.md",
      ".cursor/plans/my-plan-2026-12-05.plan.md",
    ]) {
      const r = resolveLaunchTarget({
        ...base,
        plan,
        planExists: exists(["my-plan-2026-12-05.plan.md"]),
      });
      expect(r.ok && r.target.label).toBe("my-plan-2026-12-05");
    }
  });

  it("refuses a plan other than the HANDOFF Plan field (the session would be mislabelled)", () => {
    const r = resolveLaunchTarget({
      ...base,
      plan: "other",
      planExists: exists(["my-plan-2026-12-05.plan.md", "other.plan.md"]),
    });
    expect(r.ok).toBe(false);
    if (!r.ok)
      expect(r.message).toContain(
        "/run-plan runs the HANDOFF Plan field (my-plan-2026-12-05.plan.md)",
      );
  });

  it("refuses a plan that is not on disk", () => {
    const r = resolveLaunchTarget({ ...base, plan: "my-plan-2026-12-05", planExists: exists([]) });
    expect(r.ok).toBe(false);
  });

  it("refuses when HANDOFF names no plan", () => {
    const r = resolveLaunchTarget({
      ...base,
      handoff: "- **Plan:** none\n",
      planExists: exists([]),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("agent-kit launch --all");
  });

  it("--all names the session after the queue command and the repository", () => {
    const r = resolveLaunchTarget({ ...base, all: true, planExists: exists([]) });
    expect(r).toEqual({
      ok: true,
      target: { label: "run-plan-all-repo", slash: "/run-plan-all", plan: null },
    });
  });

  it("--all with a plan argument is refused", () => {
    const r = resolveLaunchTarget({ ...base, all: true, plan: "x", planExists: exists([]) });
    expect(r.ok).toBe(false);
  });
});

describe("normalizePlanArg", () => {
  it("rejects names a plan file cannot have", () => {
    expect(normalizePlanArg("a b")).toBeNull();
    expect(normalizePlanArg("")).toBeNull();
  });
});

describe("checkLaunchVersion", () => {
  it("blocks a claude older than the launcher floor", () => {
    const r = checkLaunchVersion("2.1.300 (Claude Code)");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain(CLAUDE_LAUNCH_MIN_VERSION);
  });

  it("passes the floor and newer versions", () => {
    expect(checkLaunchVersion(`${CLAUDE_LAUNCH_MIN_VERSION} (Claude Code)`)).toEqual({
      ok: true,
      version: CLAUDE_LAUNCH_MIN_VERSION,
    });
    expect(checkLaunchVersion("2.1.353 (Claude Code)")).toEqual({ ok: true, version: "2.1.353" });
  });

  it("warns and continues when the version is unreadable", () => {
    const r = checkLaunchVersion(null);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.warning).toContain("could not read");
  });
});

describe("launchChildEnv", () => {
  it("drops the nested-session markers and keeps the rest", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/bin", CLAUDE_CONFIG_DIR: "/c" };
    for (const key of CLAUDE_NESTED_SESSION_KEYS) env[key] = "1";
    const out = launchChildEnv(env);
    for (const key of CLAUDE_NESTED_SESSION_KEYS) expect(out[key]).toBeUndefined();
    expect(out).toMatchObject({ PATH: "/bin", CLAUDE_CONFIG_DIR: "/c" });
  });
});

describe("shellQuoteArg", () => {
  it("quotes only what needs it", () => {
    expect(shellQuoteArg("/run-plan")).toBe("/run-plan");
    expect(shellQuoteArg("run-plan-all repo")).toBe("'run-plan-all repo'");
    expect(shellQuoteArg("it's")).toBe(`'it'\\''s'`);
  });
});

describe("help groups", () => {
  it("lists launch under MISSION", () => {
    expect(CLI_HELP_GROUPS.find((g) => g.id === "mission")?.commands).toContain("launch");
  });
});

describe("parseLaunchHarness", () => {
  it("defaults to claude and accepts the supported ids in any case", () => {
    expect(parseLaunchHarness(undefined)).toBe("claude");
    expect(parseLaunchHarness("")).toBe("claude");
    expect(parseLaunchHarness("claude")).toBe("claude");
    expect(parseLaunchHarness(" PI ")).toBe("pi");
    expect(parseLaunchHarness("codex")).toBe("codex");
    expect(parseLaunchHarness("grok")).toBe("grok");
  });

  it("rejects an unknown harness", () => {
    expect(parseLaunchHarness("qwen")).toBeNull();
  });
});

describe("missingCapabilitiesLine", () => {
  it("is silent for claude, which has every launch capability", () => {
    expect(missingCapabilitiesLine("claude")).toBeNull();
  });

  it("names remote control for pi", () => {
    expect(LAUNCH_CAPABILITIES.pi).toEqual({
      sessionName: true,
      remoteControl: false,
      statusLine: true,
    });
    expect(missingCapabilitiesLine("pi")).toBe(
      "pi: started without remote control (not supported by this harness at launch).",
    );
  });
});

describe("buildPiLaunchArgv", () => {
  it("names the session after the label and passes the prompt after --", () => {
    expect(buildPiLaunchArgv("my-plan-2026-12-05", "/run-plan")).toEqual([
      "--name",
      "my-plan-2026-12-05",
      "--",
      "/run-plan",
    ]);
  });

  it("never asks pi to share the session", () => {
    const argv = buildPiLaunchArgv("x", "/run-plan-all").join(" ");
    expect(argv).not.toContain("share");
  });
});

describe("resolvePiLaunchPrompt", () => {
  const listing = (stdout: string, code = 0): PiRunner => {
    return async () => ({ code, stdout, stderr: "", missing: false });
  };
  const withBridge =
    "User packages:\n  npm:@scope/kit@1.2.3\n    /home/u/.pi/agent/npm/node_modules/@scope/kit\n";

  it("types the slash when the kit extension is in pi's user packages", async () => {
    const r = await resolvePiLaunchPrompt({
      root: "/work/repo",
      slash: "/run-plan",
      run: listing(withBridge),
      packageName: "@scope/kit",
      sourceExists: () => false,
    });
    expect(r).toEqual({ ok: true, prompt: "/run-plan", bridge: true });
  });

  it("points at the command file and warns when the extension is not listed", async () => {
    const r = await resolvePiLaunchPrompt({
      root: "/work/repo",
      slash: "/run-plan-all",
      run: listing("User packages:\n  npm:@other/pkg@1.0.0\n"),
      packageName: "@scope/kit",
      sourceExists: (file) => file === slashSourcePath("/run-plan-all"),
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.bridge).toBe(false);
      expect(r.prompt).toBe(interactiveSlashPointer("run-plan-all", "pi"));
      expect(r.warning).toContain("agent-kit pi install");
    }
  });

  it("treats a failed or missing pi list as no extension", async () => {
    const missing: PiRunner = async () => ({ code: null, stdout: "", stderr: "", missing: true });
    for (const run of [listing(withBridge, 1), missing]) {
      const r = await resolvePiLaunchPrompt({
        root: "/work/repo",
        slash: "/run-plan",
        run,
        packageName: "@scope/kit",
        sourceExists: () => true,
      });
      expect(r.ok && r.bridge).toBe(false);
    }
  });

  it("fails closed when neither the extension nor the command file exists", async () => {
    const r = await resolvePiLaunchPrompt({
      root: "/work/repo",
      slash: "/run-plan",
      run: listing(""),
      packageName: "@scope/kit",
      sourceExists: () => false,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain(".cursor/commands/run-plan.md");
  });

  it("checks the command file under the project root by default", async () => {
    const root = await makeTempDir("launch-pi-");
    await mkdir(path.join(root, ".cursor", "commands"), { recursive: true });
    await writeFile(path.join(root, ".cursor", "commands", "run-plan.md"), "# run-plan\n");
    const r = await resolvePiLaunchPrompt({
      root,
      slash: "/run-plan",
      run: listing(""),
      packageName: "@scope/kit",
    });
    expect(r.ok && r.bridge).toBe(false);
  });
});

describe("interactiveSlashPointer", () => {
  it("points at the SoT file, keeps the HITL fallback and ends with the slash", () => {
    const text = interactiveSlashPointer("run-plan", "pi");
    expect(text).toContain("Read `.cursor/commands/run-plan.md` now");
    expect(text).toContain("HITL_GATE:");
    expect(text).toContain("Never `/git-prod` without an explicit operator yes.");
    expect(text).not.toContain("headless");
    expect(text.endsWith("\n/run-plan")).toBe(true);
  });
});

describe("codex launch", () => {
  const target = {
    label: "my-plan-2026-12-05",
    slash: "/run-plan" as const,
    plan: "my-plan-2026-12-05.plan.md",
  };

  it("names session, remote control and status line as missing", () => {
    expect(missingCapabilitiesLine("codex")).toBe(
      "codex: started without session name, remote control, status line (not supported by this harness at launch).",
    );
  });

  it("passes only the first prompt: no name, remote or remote-control flag", () => {
    expect(buildCodexLaunchArgv("hello")).toEqual(["hello"]);
  });

  it("starts codex from a pointer to the command file", async () => {
    const r = await prepareHarnessLaunch("codex", target, "/work/repo", {
      sourceExists: (file) => file === slashSourcePath("/run-plan"),
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.bin).toBe("codex");
      expect(r.argv).toEqual([interactiveSlashPointer("run-plan", "the Codex CLI")]);
      expect(r.argv.join(" ")).not.toMatch(/--remote|remote-control|--name/);
      expect(r.notes).toEqual([missingCapabilitiesLine("codex")]);
    }
  });

  it("fails closed when the command file is missing", async () => {
    const r = await prepareHarnessLaunch("codex", { ...target, slash: "/run-plan-all" }, "/w", {
      sourceExists: () => false,
    });
    expect(r).toEqual({
      ok: false,
      message:
        ".cursor/commands/run-plan-all.md is missing, so the Codex CLI has no /run-plan-all contract to follow. Install the kit (`agent-kit install`) and retry.",
    });
  });

  it("pointerLaunchPrompt reads the command file under the root by default", async () => {
    const root = await makeTempDir("launch-codex-");
    expect(pointerLaunchPrompt({ root, slash: "/run-plan", host: "x" }).ok).toBe(false);
    await mkdir(path.join(root, ".cursor", "commands"), { recursive: true });
    await writeFile(path.join(root, ".cursor", "commands", "run-plan.md"), "# run-plan\n");
    expect(pointerLaunchPrompt({ root, slash: "/run-plan", host: "x" }).ok).toBe(true);
  });
});

describe("prepareHarnessLaunch (pi)", () => {
  it("names the pi session and notes the missing remote control", async () => {
    const run: PiRunner = async () => ({
      code: 0,
      stdout: "User packages:\n  npm:@scope/kit@1.0.0\n",
      stderr: "",
      missing: false,
    });
    const r = await prepareHarnessLaunch(
      "pi",
      { label: "p", slash: "/run-plan", plan: "p.plan.md" },
      "/w",
      { piRun: run, sourceExists: () => true },
    );
    // KIT_PACKAGE_NAME is not @scope/kit, so this is the pointer path with a warning.
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.bin).toBe("pi");
      expect(r.argv.slice(0, 3)).toEqual(["--name", "p", "--"]);
      expect(r.notes.at(-1)).toBe(missingCapabilitiesLine("pi"));
    }
  });
});

describe("grok launch", () => {
  const target = {
    label: "my-plan-2026-12-05",
    slash: "/run-plan" as const,
    plan: "my-plan-2026-12-05.plan.md",
  };
  const trusted = async () => ({ trusted: true as boolean | null });
  const untrusted = async () => ({ trusted: false as boolean | null });
  const unknown = async () => ({
    trusted: null as boolean | null,
    reason: "`grok inspect --json` failed",
  });
  const adapterOk = async () => null;
  const adapterMissing = async (_root: string, slash: string) =>
    `.claude/commands/${slash.slice(1)}.md`;

  it("names session, remote control and status line as missing", () => {
    expect(missingCapabilitiesLine("grok")).toBe(
      "grok: started without session name, remote control, status line (not supported by this harness at launch).",
    );
  });

  it("types the slash as the first prompt, with no name or remote flag", () => {
    expect(buildGrokLaunchArgv("/run-plan-all")).toEqual(["/run-plan-all"]);
  });

  it("starts grok in a trusted folder with the Claude Code adapter", async () => {
    const r = await prepareHarnessLaunch("grok", target, "/w", {
      grokTrustFn: trusted,
      claudeAdapterMissing: adapterOk,
    });
    expect(r).toEqual({
      ok: true,
      bin: "grok",
      argv: ["/run-plan"],
      notes: [missingCapabilitiesLine("grok")],
      installHint: "Install Grok Build (the `grok` CLI), then retry.",
    });
  });

  it("refuses without the Claude Code adapter, before asking grok about trust", async () => {
    let asked = false;
    const msg = await grokLaunchError({
      root: "/w",
      slash: "/run-plan",
      trustFn: async () => {
        asked = true;
        return { trusted: true };
      },
      adapterMissing,
    });
    expect(msg).toContain(".claude/commands/run-plan.md is missing");
    expect(msg).toContain("agent-kit install --claude");
    expect(asked).toBe(false);
  });

  it("refuses in an untrusted folder or when trust cannot be read", async () => {
    const no = await grokLaunchError({
      root: "/w",
      slash: "/run-plan",
      trustFn: untrusted,
      adapterMissing: adapterOk,
    });
    expect(no).toMatch(/^Grok Build does not trust this folder/);
    expect(no).toContain("grok --trust");
    const maybe = await grokLaunchError({
      root: "/w",
      slash: "/run-plan",
      trustFn: unknown,
      adapterMissing: adapterOk,
    });
    expect(maybe).toContain(
      "could not confirm that Grok Build trusts this folder (`grok inspect --json` failed)",
    );
  });

  it("fails the launch on a precondition, but --dry-run prints with a note", async () => {
    const deps = { grokTrustFn: untrusted, claudeAdapterMissing: adapterOk };
    const run = await prepareHarnessLaunch("grok", target, "/w", deps);
    expect(run.ok).toBe(false);
    const dry = await prepareHarnessLaunch("grok", target, "/w", { ...deps, dryRun: true });
    expect(dry.ok).toBe(true);
    if (dry.ok) {
      expect(dry.argv).toEqual(["/run-plan"]);
      expect(dry.notes[0]).toMatch(/^grok: Grok Build does not trust this folder/);
    }
  });

  it("checks the adapter under the project root by default", async () => {
    const root = await makeTempDir("launch-grok-");
    const missing = await grokLaunchError({ root, slash: "/run-plan", trustFn: trusted });
    expect(missing).toContain(path.join(".claude", "commands", "run-plan.md"));
    await mkdir(path.join(root, ".claude", "commands"), { recursive: true });
    await writeFile(path.join(root, ".claude", "commands", "run-plan.md"), "pointer\n");
    expect(await grokLaunchError({ root, slash: "/run-plan", trustFn: trusted })).toBeNull();
  });
});
