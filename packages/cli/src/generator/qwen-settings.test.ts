import { spawnSync } from "node:child_process";
import { cp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import { RESOLVE_AGENT_KIT_REL } from "./claude-session-start-hook.js";
import {
  mergeQwenSettings,
  QWEN_GUARD_MARKER,
  QWEN_SESSION_START_MARKER,
  QWEN_SETTINGS_LEDGER_REL,
  QWEN_SETTINGS_REL,
  qwenManualSteps,
  qwenSettingsDrifted,
  writeQwenSettings,
} from "./qwen-settings.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");

type Entry = Record<string, unknown> & { command: string };
type Group = { matcher?: string; hooks: [Entry, ...Entry[]] };
type Settings = { hooks: Record<"SessionStart" | "PreToolUse", [Group, ...Group[]]> };
const parse = (text: string | null) => JSON.parse(text ?? "") as Settings;

/** Merge once, change the result, and give the text back. */
function edited(change: (settings: Settings) => void): string {
  const settings = parse(mergeQwenSettings(null).content);
  change(settings);
  return JSON.stringify(settings, null, 2);
}

const LEDGER = {
  statusLineWritten: [],
  schemaVersion: 1 as const,
  denyRowsWritten: [],
  allowRowsWritten: [],
  hookEntriesWritten: [
    { event: "SessionStart", marker: QWEN_SESSION_START_MARKER },
    { event: "PreToolUse", marker: QWEN_GUARD_MARKER },
  ],
};

describe("mergeQwenSettings", () => {
  it("writes the two hooks into a new file and nothing else", () => {
    const { status, content } = mergeQwenSettings(null);
    expect(status).toBe("applied");
    const settings = parse(content);
    expect(Object.keys(settings)).toEqual(["hooks"]);
    expect(Object.keys(settings.hooks)).toEqual(["SessionStart", "PreToolUse"]);
    expect(settings.hooks.SessionStart[0].hooks[0].command).toContain(QWEN_SESSION_START_MARKER);
    expect(settings.hooks.PreToolUse[0].matcher).toBe("^(run_shell_command|monitor)$");
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toContain(QWEN_GUARD_MARKER);
    expect(content).not.toMatch(/permissions|usageStatistics|folderTrust|telemetry/i);
  });

  it("is idempotent and leaves the text as it was", () => {
    const first = mergeQwenSettings(null).content;
    const compact = JSON.stringify(parse(first));
    expect(mergeQwenSettings(first)).toMatchObject({ status: "unchanged", content: first });
    expect(mergeQwenSettings(compact)).toMatchObject({ status: "unchanged", content: compact });
  });

  it("keeps the user's keys, hooks and event order", () => {
    const mine = {
      $version: 3,
      security: { folderTrust: { enabled: true } },
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "./bell.sh" }] }],
        PreToolUse: [{ matcher: "read_file", hooks: [{ type: "command", command: "./a.sh" }] }],
        disabled: ["bell"],
      },
    };
    const { content, status } = mergeQwenSettings(JSON.stringify(mine));
    expect(status).toBe("applied");
    const next = JSON.parse(content ?? "");
    expect(next).toMatchObject({ $version: 3, security: mine.security });
    expect(next.hooks.Stop).toEqual(mine.hooks.Stop);
    expect(next.hooks.disabled).toEqual(["bell"]);
    expect(next.hooks.PreToolUse[0]).toEqual(mine.hooks.PreToolUse[0]);
    expect(next.hooks.PreToolUse).toHaveLength(2);
  });

  it("refreshes only the kit's entry in a group the user extended, and keeps `enabled`", () => {
    const raw = edited((s) => {
      const group = s.hooks.PreToolUse[0];
      group.matcher = "run_shell_command";
      group.hooks[0] = { ...group.hooks[0], command: `old ${QWEN_GUARD_MARKER}`, enabled: false };
      group.hooks.push({ type: "command", command: "./mine.sh" });
    });
    const { status, content } = mergeQwenSettings(raw);
    expect(status).toBe("refreshed");
    const [group] = parse(content).hooks.PreToolUse;
    expect(group.matcher).toBe("run_shell_command");
    expect(group.hooks[0].command).not.toMatch(/^old /);
    expect(group.hooks[0].enabled).toBe(false);
    expect(group.hooks[1]?.command).toBe("./mine.sh");
    expect(mergeQwenSettings(content).status).toBe("unchanged");
  });

  it("does not bring back a hook the user deleted, with the ledger", () => {
    const raw = edited((s) => {
      Reflect.deleteProperty(s.hooks, "PreToolUse");
    });
    expect(mergeQwenSettings(raw, { ledger: LEDGER })).toMatchObject({
      status: "unchanged",
      content: raw,
    });
    expect(mergeQwenSettings(raw).status).toBe("applied");
  });

  it.each([
    ["comments", '{\n  // mine\n  "model": {}\n}\n'],
    ["invalid JSON", "{ nope"],
    ["a list at the top", "[]"],
    ["hooks that are not an object", '{"hooks":[]}'],
    ["an event that is not a list", '{"hooks":{"PreToolUse":{}}}'],
  ])("does not merge into %s", (_name, raw) => {
    expect(mergeQwenSettings(raw)).toMatchObject({ status: "unavailable", content: null });
  });

  it("prints steps that merge to the same hooks", () => {
    const steps = qwenManualSteps();
    const pasted = steps.slice(steps.indexOf("{"));
    expect(mergeQwenSettings(pasted).status).toBe("unchanged");
  });
});

describe("writeQwenSettings", () => {
  const read = (root: string, rel: string) => readFile(path.join(root, rel), "utf8");

  async function repo(settings?: string): Promise<string> {
    const root = await makeTempDir("ak-qwen-settings-");
    await mkdir(path.join(root, ".cursor"));
    await mkdir(path.join(root, ".qwen"));
    if (settings !== undefined) await writeFile(path.join(root, QWEN_SETTINGS_REL), settings);
    return root;
  }

  it("writes the file and its ledger once", async () => {
    const root = await repo();
    expect(await writeQwenSettings(root)).toEqual({
      status: "applied",
      written: [QWEN_SETTINGS_REL, QWEN_SETTINGS_LEDGER_REL],
    });
    const ledger = JSON.parse(await read(root, QWEN_SETTINGS_LEDGER_REL));
    expect(ledger.hookEntriesWritten).toHaveLength(2);
    expect(ledger.hookEntriesWritten).toEqual(expect.arrayContaining(LEDGER.hookEntriesWritten));
    expect([...ledger.denyRowsWritten, ...ledger.allowRowsWritten]).toEqual([]);
    expect(await writeQwenSettings(root)).toEqual({ status: "unchanged", written: [] });
    expect(await qwenSettingsDrifted(root)).toBe(false);
  });

  it("respects a deletion on the next run", async () => {
    const root = await repo();
    await writeQwenSettings(root);
    const without = edited((s) => {
      Reflect.deleteProperty(s.hooks, "PreToolUse");
    });
    await writeFile(path.join(root, QWEN_SETTINGS_REL), without);
    expect(await writeQwenSettings(root)).toEqual({ status: "unchanged", written: [] });
    expect(await read(root, QWEN_SETTINGS_REL)).toBe(without);
    expect(await qwenSettingsDrifted(root)).toBe(false);
  });

  it("reports drift for an old hook text and does not write", async () => {
    const old = edited((s) => {
      s.hooks.SessionStart[0].hooks[0].command = `old ${QWEN_SESSION_START_MARKER}`;
    });
    const root = await repo(old);
    expect(await qwenSettingsDrifted(root)).toBe(true);
    expect(await read(root, QWEN_SETTINGS_REL)).toBe(old);
  });

  it("leaves a file with comments byte for byte", async () => {
    const mine = '{\n  // mine\n  "model": {}\n}\n';
    const root = await repo(mine);
    expect(await writeQwenSettings(root)).toEqual({ status: "unavailable", written: [] });
    expect(await read(root, QWEN_SETTINGS_REL)).toBe(mine);
    await expect(read(root, QWEN_SETTINGS_LEDGER_REL)).rejects.toThrow();
  });

  it.skipIf(process.platform === "win32").each([QWEN_SETTINGS_REL, QWEN_SETTINGS_LEDGER_REL])(
    "refuses a symlinked %s that leaves the project",
    async (rel) => {
      const root = await repo();
      const outside = path.join(await makeTempDir("ak-qwen-outside-"), "mine.json");
      await writeFile(outside, "{}\n");
      await symlink(outside, path.join(root, rel));
      expect(await writeQwenSettings(root)).toEqual({ status: "skipped-symlink", written: [] });
      expect(await readFile(outside, "utf8")).toBe("{}\n");
    },
  );
});

describe.skipIf(process.platform === "win32")("the hook commands in a shell", () => {
  const settings = parse(mergeQwenSettings(null).content);
  const sessionStart = settings.hooks.SessionStart[0].hooks[0].command;
  const guard = settings.hooks.PreToolUse[0].hooks[0].command;

  /** A project whose own CLI echoes its arguments and stdin. */
  async function project(withCli: boolean): Promise<string> {
    const root = path.join(await makeTempDir("ak-qwen-hook-"), "my project");
    await mkdir(path.dirname(path.join(root, RESOLVE_AGENT_KIT_REL)), { recursive: true });
    await cp(path.join(REPO_ROOT, RESOLVE_AGENT_KIT_REL), path.join(root, RESOLVE_AGENT_KIT_REL));
    if (withCli) {
      await mkdir(path.join(root, "node_modules/.bin"), { recursive: true });
      await writeFile(
        path.join(root, "node_modules/.bin/agent-kit"),
        '#!/bin/sh\nprintf "%s|" "$@"\ncat\n',
        { mode: 0o755 },
      );
    }
    return root;
  }

  function run(command: string, root: string) {
    return spawnSync("bash", ["-c", command], {
      cwd: "/",
      input: "payload",
      encoding: "utf8",
      env: { HOME: root, PATH: "/usr/bin:/bin", QWEN_PROJECT_DIR: root },
    });
  }

  it("runs the project CLI with the qwen format and passes the payload on", async () => {
    const root = await project(true);
    expect(run(sessionStart, root).stdout).toBe("hook|session-start|--format|qwen|payload");
    expect(run(guard, root).stdout).toBe("guard|shell|--format|qwen|payload");
  });

  it("without a CLI: the context hook says so, the guard is silent, both exit 0", async () => {
    const root = await project(false);
    const context = run(sessionStart, root);
    expect(context.status).toBe(0);
    expect(context.stdout).toContain("no kit context and no shell guard");
    expect(run(guard, root)).toMatchObject({ status: 0, stdout: "" });
  });
});
