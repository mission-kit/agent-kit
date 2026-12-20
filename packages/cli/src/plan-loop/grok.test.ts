import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import {
  getBackend,
  grokBackend,
  grokHeadlessArgs,
  grokReviewArgs,
  listBackendIds,
  VENDOR_SECRET_ENV,
} from "./backends.js";
import { runHeadlessDispatch } from "./dispatch.js";
import { detectHitlGate, type TurnResult, TurnWatcher } from "./hitl-relay.js";
import { parseSentinelFromLog, parseTickResultStatus } from "./sentinel.js";
import { parseStreamLine, type StreamEvent } from "./stream-events.js";
import { StreamRenderer } from "./stream-render.js";
import { readResultUsage } from "./token-usage.js";

/**
 * Fixture provenance: `grok-stream-2.0.13.jsonl` is the real output of
 * `grok -p <prompt> --output-format stream-json --always-approve --cwd <dir>`
 * on Grok Build 2.0.13 (Linux, 2026-12-06), run by the operator in a scratch
 * repository. Sanitized: the scratch path is `/repo`, the session and request
 * ids are fixed placeholders and the tool call ids are `call-<n>`; event
 * types, keys and order are the recorded ones.
 */
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const GROK_FIXTURE = readFileSync(path.join(FIXTURES, "grok-stream-2.0.13.jsonl"), "utf8");
const PLAIN = { isTTY: false, env: {}, columns: 120 } as const;

type SpawnFn = typeof spawn;

function mockSpawn(input: { exitCode?: number; stdout?: string; stderr?: string }) {
  return vi.fn((_cmd: string, _args: string[], _opts: unknown) => {
    const ee = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => boolean;
    };
    ee.stdout = new EventEmitter();
    ee.stderr = new EventEmitter();
    ee.kill = () => true;
    queueMicrotask(() => {
      if (input.stdout) ee.stdout.emit("data", Buffer.from(input.stdout));
      if (input.stderr) ee.stderr.emit("data", Buffer.from(input.stderr));
      ee.emit("close", input.exitCode ?? 0);
    });
    return ee as unknown as ReturnType<SpawnFn>;
  });
}

async function tmpDir(): Promise<string> {
  return makeTempDir("agent-kit-grok-");
}

function renderAll(text: string): string {
  const parts: string[] = [];
  const renderer = new StreamRenderer({ ...PLAIN, write: (s) => void parts.push(s) });
  renderer.feed(text);
  renderer.end();
  return parts.join("");
}

const fixtureEvents = (): StreamEvent[] =>
  GROK_FIXTURE.split("\n")
    .filter((l) => l.trim())
    .flatMap((l) => parseStreamLine(l));

describe("grok stream-json (recorded 2.0.13 run)", () => {
  it("parses every line: no unparsed event", () => {
    expect(fixtureEvents().filter((e) => e.kind === "unparsed")).toEqual([]);
  });

  it("names the tools from `function.name`, `shellToolCall` and `readToolCall`", () => {
    const uses = fixtureEvents().filter((e) => e.kind === "tool_use");
    expect(uses.map((e) => (e.kind === "tool_use" ? e.name : ""))).toEqual([
      "glob",
      "glob",
      "shell",
      "shell",
      "read",
    ]);
    // `function.arguments` is a JSON string: summarized from its parsed keys.
    expect(uses[0]).toEqual({
      kind: "tool_use",
      name: "glob",
      summary: '{"target_directory":"README.txt"}',
    });
    expect(uses[4]).toEqual({ kind: "tool_use", name: "read", summary: "/repo/README.txt" });
  });

  it("marks the failed read as an error and the run's result as ok", () => {
    const results = fixtureEvents().filter((e) => e.kind === "tool_result");
    expect(results.map((e) => (e.kind === "tool_result" ? e.ok : null))).toEqual([
      true,
      true,
      true,
      true,
      false,
    ]);
    expect(results[4]).toEqual({
      kind: "tool_result",
      ok: false,
      line: '{"errorMessage":"File not found"}',
    });
    const final = fixtureEvents().filter((e) => e.kind === "result");
    expect(final).toEqual([
      expect.objectContaining({ kind: "result", ok: true, status: "success", durationMs: 18567 }),
    ]);
  });

  it("renders status lines only (thinking stays silent, never raw NDJSON)", () => {
    const out = renderAll(GROK_FIXTURE);
    // No event line reaches the terminal (a tool payload may still be JSON).
    expect(out).not.toMatch(/^\{"type":/m);
    expect(out).not.toContain("The user wants me");
    const lines = out.split("\n");
    expect(lines[0]).toBe("· prompt sent · 71 chars");
    expect(lines).toContain('✧ glob · {"target_directory":"README.txt"}');
    expect(lines).toContain("✧ read · /repo/README.txt");
    expect(lines).toContain('  · error · {"errorMessage":"File not found"}');
    expect(lines.at(-2)).toMatch(/^✦ result success · 18\.6s/);
  });

  it("feeds the relay watcher: assistant texts and the result text", () => {
    const turns: TurnResult[] = [];
    const watcher = new TurnWatcher((t) => turns.push(t));
    watcher.feed(GROK_FIXTURE);
    watcher.end();
    expect(turns).toHaveLength(1);
    expect(turns[0]?.isError).toBe(false);
    expect(turns[0]?.subtype).toBe("success");
    expect(turns[0]?.assistantTexts).toHaveLength(2);
    expect(turns[0]?.sessionId).toBe("00000000-0000-4000-8000-000000000001");
    expect(parseTickResultStatus(GROK_FIXTURE)).toEqual({
      isError: false,
      subtype: "success",
      errors: [],
    });
  });

  it("reads grok's camelCase usage (cached input counted once, output apart)", () => {
    const last = GROK_FIXTURE.trim().split("\n").at(-1) ?? "";
    expect(readResultUsage(JSON.parse(last))).toEqual({
      usage: {
        inputTokens: 17092 + 84352,
        cachedInputTokens: 84352,
        outputTokens: 1084,
        totalTokens: 17092 + 84352 + 1084,
      },
      cumulative: false,
    });
  });
});

describe("grok result text glues messages with nothing added", () => {
  // grok writes text before and after a tool call as separate `assistant`
  // messages, and `result.result` joins them with no separator.
  const session = "s-1";
  const lines = (first: string, second: string) =>
    [
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: first }] },
        session_id: session,
      }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: second }] },
        session_id: session,
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: `${first}${second}`,
        session_id: session,
      }),
      "",
    ].join("\n");

  it("still finds LOOP_TICK_RESULT after an earlier message with no trailing newline", () => {
    expect(parseSentinelFromLog(lines("Edited the plan.", "LOOP_TICK_RESULT: continue"))).toEqual({
      kind: "continue",
    });
  });

  it("still detects a HITL_GATE opening the second message", () => {
    const turns: TurnResult[] = [];
    const watcher = new TurnWatcher((t) => turns.push(t));
    watcher.feed(lines("Checked the queue.", "HITL_GATE: demo | Alpha | Beta\n1. Alpha\n2. Beta"));
    watcher.end();
    const turn = turns[0];
    expect(turn).toBeDefined();
    if (!turn) return;
    expect(detectHitlGate(turn.resultText, turn.assistantTexts)).toMatchObject({
      askId: "demo",
      labels: ["Alpha", "Beta"],
    });
  });
});

describe("grok argv", () => {
  it("passes the prompt as -p's own value, then the documented headless flags", () => {
    expect(grokHeadlessArgs({ workspace: "/w", prompt: "/run-plan", model: "grok-4.7" })).toEqual([
      "-p",
      "/run-plan",
      "--output-format",
      "stream-json",
      "--always-approve",
      "--cwd",
      "/w",
      "--model",
      "grok-4.7",
    ]);
  });

  it("carries no cursor-only flag and no --trust", () => {
    const all = [
      ...grokHeadlessArgs({ workspace: "/w", prompt: "p" }),
      ...grokReviewArgs({ workspace: "/w", prompt: "p" }),
    ];
    for (const flag of ["--force", "--workspace", "--mode", "--trust"]) {
      expect(all).not.toContain(flag);
    }
  });

  it("read-only argv: no always-approve, read-only sandbox, plan mode, no subagents", () => {
    const args = grokReviewArgs({ workspace: "/tmp/empty", prompt: "review" });
    expect(args).not.toContain("--always-approve");
    expect(args).toEqual([
      "-p",
      "review",
      "--output-format",
      "stream-json",
      "--permission-mode",
      "plan",
      "--sandbox",
      "read-only",
      "--no-subagents",
      "--cwd",
      "/tmp/empty",
    ]);
  });
});

describe("grokBackend", () => {
  beforeEach(() => vi.stubEnv("NO_COLOR", "1"));
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("is registered and resolves the `grok` binary", () => {
    expect(listBackendIds()).toContain("grok");
    expect(getBackend("grok")).toBe(grokBackend);
  });

  it("spawns `grok -p` in the workspace and records a gate as an honest no-relay stop", async () => {
    const dir = await tmpDir();
    const logPath = path.join(dir, "tick.log");
    const gate = "HITL_GATE: demo | Alpha | Beta\n1. Alpha\n2. Beta";
    const spawnFn = mockSpawn({
      stdout: `${[
        JSON.stringify({ type: "system", subtype: "init", session_id: "s", model: "grok-4.7" }),
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: gate }] },
          session_id: "s",
        }),
        JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: gate,
          session_id: "s",
        }),
      ].join("\n")}\n`,
    });
    const logs: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const result = await grokBackend.run({
      workspace: dir,
      prompt: "tick",
      logPath,
      spawnFn: spawnFn as unknown as SpawnFn,
      log: (l) => logs.push(l),
      hitl: { isTTY: false },
    });
    write.mockRestore();
    expect(spawnFn.mock.calls[0]?.[0]).toBe("grok");
    expect(spawnFn.mock.calls[0]?.[1]).toEqual(
      grokHeadlessArgs({ workspace: dir, prompt: "tick" }),
    );
    expect((spawnFn.mock.calls[0]?.[2] ?? {}) as { cwd?: string }).toMatchObject({ cwd: dir });
    expect(result.hitl?.stop).toMatchObject({ askId: "demo", cause: "no relay" });
    expect(result.hitl?.stop?.message).toContain("backend grok has no relay");
    expect(logs.join("\n")).toContain("grok --trust");
  });

  it("redacts an inherited XAI_API_KEY from the log and the echo", async () => {
    expect(VENDOR_SECRET_ENV).toContain("XAI_API_KEY");
    const secret = "example-grok-key-0123456789";
    vi.stubEnv("XAI_API_KEY", secret);
    const dir = await tmpDir();
    const logPath = path.join(dir, "tick.log");
    const spawnFn = mockSpawn({
      stdout: `${JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: `key ${secret}` }] },
      })}\n`,
      stderr: `warn ${secret}\n`,
    });
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await grokBackend.run({
      workspace: dir,
      prompt: "tick",
      logPath,
      spawnFn: spawnFn as unknown as SpawnFn,
      log: () => {},
    });
    const echoed = write.mock.calls.map((c) => String(c[0])).join("");
    write.mockRestore();
    const logText = await readFile(logPath, "utf8");
    expect(logText).not.toContain(secret);
    expect(logText).toContain("[XAI_API_KEY]");
    expect(echoed).not.toContain(secret);
  });

  it("refuses a slash prompt when the adapter grok reads is missing", async () => {
    const dir = await tmpDir();
    const spawnFn = mockSpawn({});
    const grokTrustFn = vi.fn(async () => ({ trusted: true }));
    await expect(
      grokBackend.run({
        workspace: dir,
        prompt: "/run-plan go",
        logPath: path.join(dir, "tick.log"),
        spawnFn: spawnFn as unknown as SpawnFn,
        log: () => {},
        grokTrustFn,
      }),
    ).rejects.toThrow(/\.claude\/commands\/run-plan\.md is missing/);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("refuses a slash prompt unless Grok Build trusts the workspace", async () => {
    const dir = await tmpDir();
    await mkdir(path.join(dir, ".claude", "commands"), { recursive: true });
    await writeFile(path.join(dir, ".claude", "commands", "run-plan.md"), "adapter\n");
    const run = (trust: { trusted: boolean | null; reason?: string }, spawnFn: SpawnFn) =>
      grokBackend.run({
        workspace: dir,
        prompt: "/run-plan go",
        logPath: path.join(dir, "tick.log"),
        spawnFn,
        log: () => {},
        grokTrustFn: async () => trust,
      });

    const untrusted = mockSpawn({});
    await expect(run({ trusted: false }, untrusted as unknown as SpawnFn)).rejects.toThrow(
      /does not trust this workspace.*grok --trust/,
    );
    expect(untrusted).not.toHaveBeenCalled();

    const unknown = mockSpawn({});
    await expect(
      run({ trusted: null, reason: "`grok inspect --json` failed" }, unknown as unknown as SpawnFn),
    ).rejects.toThrow(/could not confirm.*grok inspect --json/);
    expect(unknown).not.toHaveBeenCalled();

    const trusted = mockSpawn({});
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await run({ trusted: true }, trusted as unknown as SpawnFn);
    write.mockRestore();
    expect(trusted).toHaveBeenCalledTimes(1);
  });

  it("does not ask about trust for a plain prompt", async () => {
    const dir = await tmpDir();
    const grokTrustFn = vi.fn(async () => ({ trusted: false }));
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await grokBackend.run({
      workspace: dir,
      prompt: "tick",
      logPath: path.join(dir, "tick.log"),
      spawnFn: mockSpawn({}) as unknown as SpawnFn,
      log: () => {},
      grokTrustFn,
    });
    write.mockRestore();
    expect(grokTrustFn).not.toHaveBeenCalled();
  });
});

describe("runHeadlessDispatch on grok", () => {
  afterEach(() => vi.restoreAllMocks());

  it("spawns grok with the grok argv, never the cursor-agent argv", async () => {
    const dir = await tmpDir();
    const spawnFn = mockSpawn({});
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await runHeadlessDispatch({
      backendId: "grok",
      bin: "/home/u/.local/bin/grok",
      workspace: dir,
      prompt: "hello",
      logPath: path.join(dir, "run.log"),
      spawnFn: spawnFn as unknown as SpawnFn,
      log: () => {},
    });
    write.mockRestore();
    expect(spawnFn.mock.calls[0]?.[0]).toBe("grok");
    const args = spawnFn.mock.calls[0]?.[1] ?? [];
    expect(args).toEqual(grokHeadlessArgs({ workspace: dir, prompt: "hello" }));
    expect(args).not.toContain("--force");
  });

  it("refuses a review-only session on grok (read-only flags not probed yet)", async () => {
    await expect(
      runHeadlessDispatch({
        backendId: "grok",
        bin: "grok",
        workspace: "/tmp",
        prompt: "review",
        logPath: "/tmp/never.log",
        readOnly: true,
      }),
    ).rejects.toThrow(/review-only session runs on claude or cursor-agent only/);
  });
});
