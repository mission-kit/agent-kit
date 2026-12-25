import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runGuardShellHook } from "../commands/guard.js";
import { FRESH_SESSION_HINT, HARD_RULES } from "../hooks/hard-rules.js";
import { buildSessionStartAdditionalContext } from "../hooks/session-start.js";
import { makeTempDirSync } from "../test-support/temp-dir.js";
import { KIT_PATHS } from "../utils/kit-paths.js";
import { longSessionHint, recordSessionHour, SESSION_HOURS_RELPATH } from "./session-hours.js";

const START = Date.UTC(2026, 11, 24, 1, 30);
const at = (hour: number, minute = 0) => new Date(START + hour * 3_600_000 + minute * 60_000);

function workspace(config?: object): string {
  const root = makeTempDirSync("agent-kit-session-hours-");
  execFileSync("git", ["init", "-q", root]);
  mkdirSync(path.join(root, path.dirname(SESSION_HOURS_RELPATH)), { recursive: true });
  if (config) writeFileSync(path.join(root, KIT_PATHS.contract.config), JSON.stringify(config));
  return root;
}

const ledger = (root: string) =>
  JSON.parse(readFileSync(path.join(root, SESSION_HOURS_RELPATH), "utf8"));

async function hours(root: string, count: number, payload: object = { session_id: "s1" }) {
  const answers = [];
  for (let i = 0; i < count; i++) answers.push(await recordSessionHour(root, payload, at(i)));
  return answers;
}

describe("long-session hint", () => {
  it("comes in the eighth separate hour, once per hour", async () => {
    const root = workspace();
    expect(await hours(root, 8)).toEqual([...Array(7).fill(null), longSessionHint(8)]);
    expect(await recordSessionHour(root, { session_id: "s1" }, at(7, 20))).toBeNull();
    expect(await recordSessionHour(root, { session_id: "s1" }, at(8))).toBe(longSessionHint(9));
  });

  it("counts hours with activity, not elapsed time, and keeps sessions apart", async () => {
    const root = workspace();
    await recordSessionHour(root, { session_id: "s1" }, at(0));
    expect(await recordSessionHour(root, { session_id: "s1" }, at(20))).toBeNull();
    expect(await hours(root, 7, { session_id: "s2" })).toEqual(Array(7).fill(null));
  });

  it("forgets hours older than 48 hours", async () => {
    const root = workspace();
    await hours(root, 7);
    await recordSessionHour(root, { session_id: "s2" }, at(60));
    expect(Object.keys(ledger(root))).toEqual(["s2"]);
  });

  it("waits for the main session when a subagent runs the command", async () => {
    const root = workspace();
    await hours(root, 7);
    expect(await recordSessionHour(root, { session_id: "s1", agent_id: "a1" }, at(7))).toBeNull();
    expect(await recordSessionHour(root, { session_id: "s1" }, at(7, 5))).toBe(longSessionHint(8));
  });

  it("is silent with usageHints off", async () => {
    expect(await hours(workspace({ usageHints: false }), 9)).toEqual(Array(9).fill(null));
  });

  it("stores ids and hours only, out of git, and recovers from a damaged file", async () => {
    const root = workspace();
    const file = path.join(root, SESSION_HOURS_RELPATH);
    const payload = { session_id: "s1", cwd: "/secret", tool_input: { command: "secret" } };
    await recordSessionHour(root, payload, at(0));
    expect(ledger(root)).toEqual({ s1: { hours: ["2026-12-24T01"] } });
    expect(execFileSync("git", ["-C", root, "status", "--porcelain", "-uall"]).toString()).toBe("");
    writeFileSync(file, "{broken");
    await recordSessionHour(root, payload, at(1));
    expect(ledger(root)).toEqual({ s1: { hours: ["2026-12-24T02"] } });
  });

  it("writes nothing without a session id or outside a kit workspace", async () => {
    const root = workspace();
    for (const id of [undefined, "", "../x", 7]) {
      await recordSessionHour(root, { session_id: id }, at(0));
    }
    expect(existsSync(path.join(root, SESSION_HOURS_RELPATH))).toBe(false);
    const other = makeTempDirSync("agent-kit-no-kit-");
    await recordSessionHour(other, { session_id: "s1" }, at(0));
    expect(existsSync(path.join(other, path.dirname(SESSION_HOURS_RELPATH)))).toBe(false);
  });
});

describe("hooks that give the hint", () => {
  function longSession(config?: object): string {
    const root = workspace(config);
    const now = Date.now();
    const list = Array.from({ length: 8 }, (_, i) =>
      new Date(now - (i + 1) * 3_600_000).toISOString().slice(0, 13),
    );
    writeFileSync(
      path.join(root, SESSION_HOURS_RELPATH),
      JSON.stringify({ s1: { hours: list }, s2: { hours: list } }),
    );
    return root;
  }
  const guard = (root: string, command: string) =>
    runGuardShellHook("claude", {
      projectDir: root,
      readStdin: async () => ({ session_id: "s1", cwd: root, tool_input: { command } }),
    });

  it("the Bash hook adds it without a decision, and a denial still wins", async () => {
    const root = longSession();
    const denied = JSON.parse(await guard(root, "git push origin main"));
    expect(denied.hookSpecificOutput.permissionDecision).toBe("deny");
    const first = JSON.parse(await guard(root, "ls")).hookSpecificOutput;
    expect(first.additionalContext).toBe(longSessionHint(9));
    expect(first).not.toHaveProperty("permissionDecision");
    expect(await guard(root, "ls")).toBe("");
  });

  it("the session start names it and the fresh-session line, unless the hints are off", async () => {
    const context = async (root: string) =>
      (
        await buildSessionStartAdditionalContext(
          root,
          { session_id: "s1" },
          { cliScript: null, updateNotice: { env: { CI: "1" } } },
        )
      ).additional_context;
    expect(HARD_RULES).toContain(FRESH_SESSION_HINT);
    const on = await context(longSession());
    expect(on).toContain(longSessionHint(9));
    expect(on).toContain(FRESH_SESSION_HINT);
    const off = await context(longSession({ usageHints: false }));
    expect(off).not.toContain("separate hours");
    expect(off).not.toContain(FRESH_SESSION_HINT);
  });
});
