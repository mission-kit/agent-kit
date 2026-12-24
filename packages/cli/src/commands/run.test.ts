import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import { readKitEnv } from "../utils/kit-env.js";
import { displayPath, executeRun, runCommand, runPlanAllCommand } from "./run.js";

const whichCursor: (bin: string) => Promise<string | null> = async (bin) =>
  bin === "cursor-agent" ? "/usr/local/bin/cursor-agent" : null;

async function fixtureRoot(): Promise<string> {
  const root = await makeTempDir("agent-kit-run-cmd-");
  const dir = path.join(root, ".cursor", "commands");
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "backlog-add.md"),
    "---\nname: backlog-add\n---\n\nEnqueue a plan.\n",
    "utf8",
  );
  return root;
}

describe("executeRun", () => {
  it("rejects --max-pack-bytes for any slash but review-pack (usage error, nothing started)", async () => {
    const root = await fixtureRoot();
    for (const slash of ["backlog-add", "run-plan", "run-plan-all"]) {
      const result = await executeRun({
        slash,
        cwd: root,
        backend: "auto",
        dryRun: true,
        maxTicks: 10,
        sleepSeconds: 5,
        maxPackBytes: "4096",
        whichFn: whichCursor,
      });
      expect(result.exitCode, slash).toBe(1);
      expect(result.error).toBe("--max-pack-bytes only applies to review-pack");
      expect(result.stdout).toBeUndefined();
    }
    // `run` lists it (review-pack); `run-plan-all` does not.
    expect(Object.keys(runCommand.args ?? {})).toContain("max-pack-bytes");
    expect(Object.keys(runPlanAllCommand.args ?? {})).not.toContain("max-pack-bytes");
  });

  it("rejects --include-reviewed for any slash but review-pack (usage error, nothing started)", async () => {
    const root = await fixtureRoot();
    for (const slash of ["backlog-add", "run-plan", "run-plan-all"]) {
      const result = await executeRun({
        slash,
        cwd: root,
        backend: "auto",
        dryRun: true,
        maxTicks: 10,
        sleepSeconds: 5,
        includeReviewed: true,
        whichFn: whichCursor,
      });
      expect(result.exitCode, slash).toBe(1);
      expect(result.error).toBe("--include-reviewed only applies to review-pack");
      expect(result.stdout).toBeUndefined();
    }
    expect(Object.keys(runCommand.args ?? {})).toContain("include-reviewed");
    expect(Object.keys(runPlanAllCommand.args ?? {})).not.toContain("include-reviewed");
  });

  it("dry-run prints backend and L0 prompt without spawning", async () => {
    const root = await fixtureRoot();
    const result = await executeRun({
      slash: "backlog-add",
      cwd: root,
      backend: "auto",
      dryRun: true,
      maxTicks: 10,
      sleepSeconds: 5,
      whichFn: whichCursor,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("--dry-run: no agent will be started.");
    expect(result.stdout).toContain("Slash: backlog-add");
    expect(result.stdout).toContain("Backend: cursor-agent (/usr/local/bin/cursor-agent)");
    // Paths in tips are workspace-relative, never absolute (visual-kit ADR point 4).
    expect(result.stdout).toContain(
      `Command file: ${path.join(".cursor", "commands", "backlog-add.md")}`,
    );
    expect(result.stdout).not.toContain(root);
    expect(result.stdout).toContain("Enqueue a plan.");
    expect(result.stdout).toContain("numbered-list HITL");
  });

  it("collapses a home-directory binary path to ~ in tips", async () => {
    const home = os.homedir();
    const root = await fixtureRoot();
    const result = await executeRun({
      slash: "backlog-add",
      cwd: root,
      backend: "claude",
      dryRun: true,
      maxTicks: 10,
      sleepSeconds: 5,
      whichFn: async (bin) =>
        bin === "claude" ? path.join(home, ".local", "bin", "claude") : null,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      `Backend: claude (~${path.sep}${path.join(".local", "bin", "claude")})`,
    );
    expect(result.stdout).not.toContain(home);

    expect(displayPath(path.join(home, ".claude", "local", "claude"), home)).toBe(
      `~${path.sep}${path.join(".claude", "local", "claude")}`,
    );
    expect(displayPath("/usr/bin/claude", home)).toBe("/usr/bin/claude");
    expect(displayPath(home, home)).toBe("~");
    expect(displayPath(`${home}-other/claude`, home)).toBe(`${home}-other/claude`);
  });

  it("fails with an install hint when no binary is on PATH", async () => {
    const root = await fixtureRoot();
    const result = await executeRun({
      slash: "backlog-add",
      cwd: root,
      backend: "auto",
      dryRun: true,
      maxTicks: 10,
      sleepSeconds: 5,
      whichFn: async () => null,
    });
    expect(result.exitCode).toBe(1);
    expect(result.error).toContain("No agent CLI found on PATH");
    expect(result.error).toContain("cursor-agent");
  });

  it("refuses git-prod even when a binary exists", async () => {
    const result = await executeRun({
      slash: "/git-prod",
      cwd: "/tmp",
      backend: "auto",
      dryRun: true,
      maxTicks: 10,
      sleepSeconds: 5,
      whichFn: whichCursor,
    });
    expect(result.exitCode).toBe(1);
    expect(result.error).toContain("operator-gated");
    expect(result.error).toContain("Never auto /git-prod");

    const kit = await executeRun({
      slash: "kit-prod",
      cwd: "/tmp",
      backend: "auto",
      dryRun: true,
      maxTicks: 10,
      sleepSeconds: 5,
      whichFn: whichCursor,
    });
    expect(kit.exitCode).toBe(1);
    expect(kit.error).toContain("operator-gated");
  });

  it("dry-run for run-plan-all dispatches the L0 file, not the tick loop", async () => {
    const root = await makeTempDir("agent-kit-run-all-");
    const dir = path.join(root, ".cursor", "commands");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "run-plan-all.md"),
      "---\nname: run-plan-all\n---\n\nQueue several plans.\n",
      "utf8",
    );
    const result = await executeRun({
      slash: "run-plan-all",
      cwd: root,
      backend: "auto",
      dryRun: true,
      maxTicks: 10,
      sleepSeconds: 5,
      whichFn: whichCursor,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Slash: run-plan-all");
    expect(result.stdout).toContain("Queue several plans.");
    expect(result.stdout).toContain(
      `Command file: ${path.join(".cursor", "commands", "run-plan-all.md")}`,
    );
    expect(result.stdout).not.toContain("alias agent-kit run-plan");
  });

  it("--note: run-plan-all appends the operator note after the L0 body; other slashes refuse it", async () => {
    const root = await makeTempDir("agent-kit-run-all-note-");
    const dir = path.join(root, ".cursor", "commands");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "run-plan-all.md"),
      "---\nname: run-plan-all\n---\n\nQueue several plans.\n",
      "utf8",
    );
    const base = {
      cwd: root,
      backend: "auto",
      dryRun: true,
      maxTicks: 10,
      sleepSeconds: 5,
      whichFn: whichCursor,
    };
    const result = await executeRun({
      ...base,
      slash: "run-plan-all",
      note: "Re-probe: operator merged Colony #64.",
    });
    expect(result.exitCode).toBe(0);
    const out = result.stdout ?? "";
    expect(out.indexOf("## Operator resolution note")).toBeGreaterThan(
      out.indexOf("Queue several plans."),
    );
    expect(out).toContain("Re-probe: operator merged Colony #64.");
    expect(out).toContain("It is not an answer to any Ask");

    const refused = await executeRun({ ...base, slash: "backlog-add", note: "x" });
    expect(refused).toEqual({ exitCode: 1, error: "--note only applies to run-plan-all" });
    expect(Object.keys(runPlanAllCommand.args ?? {})).toContain("note");
    expect(Object.keys(runCommand.args ?? {})).not.toContain("note");
  });

  it("aliases run-plan dry-run on whichever backend detect resolves, claude included", async () => {
    const ok = await executeRun({
      slash: "run-plan",
      cwd: "/tmp",
      backend: "auto",
      dryRun: true,
      maxTicks: 10,
      sleepSeconds: 5,
      whichFn: whichCursor,
    });
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toContain("alias agent-kit run-plan");

    const claude = await executeRun({
      slash: "run-plan",
      cwd: "/tmp",
      backend: "claude",
      dryRun: true,
      maxTicks: 10,
      sleepSeconds: 5,
      whichFn: async (bin) => (bin === "claude" ? "/usr/bin/claude" : null),
    });
    expect(claude.exitCode).toBe(0);
    expect(claude.error).toBeUndefined();
    expect(claude.stdout).toContain(
      "alias agent-kit run-plan (backend claude at /usr/bin/claude, from flag)",
    );
  });
});

describe("executeRun: model roles", () => {
  async function rolesRoot(roles: unknown): Promise<string> {
    const root = await makeTempDir("agent-kit-run-roles-");
    const dir = path.join(root, ".cursor", "commands");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "run-plan-all.md"), "---\nname: run-plan-all\n---\n\nQueue.\n");
    await mkdir(path.join(root, ".cursor", "context"), { recursive: true });
    await writeFile(
      path.join(root, ".cursor", "context", "config.json"),
      JSON.stringify({ roles }),
    );
    return root;
  }
  const whichBoth = async (bin: string) =>
    bin === "cursor-agent" || bin === "claude" ? `/usr/local/bin/${bin}` : null;
  const input = { maxTicks: 10, sleepSeconds: 5, dryRun: true, whichFn: whichBoth };

  it("run-plan-all uses roles.worker.backend when no --backend is given", async () => {
    const root = await rolesRoot({ worker: { backend: "claude" } });
    const r = await executeRun({ ...input, slash: "run-plan-all", cwd: root, backend: "" });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Backend: claude (/usr/local/bin/claude)");
  });

  it("an explicit --backend beats the config", async () => {
    const root = await rolesRoot({ worker: { backend: "claude" } });
    const r = await executeRun({ ...input, slash: "run-plan-all", cwd: root, backend: "auto" });
    expect(r.stdout).toContain("Backend: cursor-agent (/usr/local/bin/cursor-agent)");
  });

  it("without roles the old default (auto) holds", async () => {
    const root = await rolesRoot(undefined);
    const r = await executeRun({ ...input, slash: "run-plan-all", cwd: root, backend: "" });
    expect(r.stdout).toContain("Backend: cursor-agent (/usr/local/bin/cursor-agent)");
  });

  it("an explicit-only backend from config never falls back when its binary is missing", async () => {
    const root = await rolesRoot({ worker: { backend: "openrouter" } });
    const r = await executeRun({ ...input, slash: "run-plan-all", cwd: root, backend: "" });
    expect(r.exitCode).toBe(1);
    expect(r.error).toMatch(/ori not found on PATH/);
  });

  it("a malformed roles value stops before detection", async () => {
    const root = await rolesRoot({ worker: { model: "a b" } });
    const r = await executeRun({ ...input, slash: "run-plan-all", cwd: root, backend: "" });
    expect(r.exitCode).toBe(1);
    expect(r.error).toMatch(/roles\.worker\.model/);
  });

  it("review-pack refuses the worker model as reviewer before anything starts", async () => {
    const root = await rolesRoot({
      worker: { model: "claude-opus-5-5" },
      reviewer: { backend: "claude", model: "opus" },
    });
    const r = await executeRun({ ...input, slash: "review-pack", cwd: root, backend: "" });
    expect(r.exitCode).toBe(1);
    expect(r.error).toMatch(/identical-model review is refused/);
    // An explicit --model that differs runs past the rule (it then needs a git repository).
    const flag = await executeRun({
      ...input,
      slash: "review-pack",
      cwd: root,
      backend: "",
      model: "fable",
    });
    expect(flag.error).toBe("the review job needs a git repository");
  });

  it("other slashes ignore roles.worker", async () => {
    const root = await rolesRoot({ worker: { backend: "claude" } });
    await writeFile(
      path.join(root, ".cursor", "commands", "backlog-add.md"),
      "---\nname: backlog-add\n---\n\nEnqueue.\n",
    );
    const r = await executeRun({ ...input, slash: "backlog-add", cwd: root, backend: "" });
    expect(r.stdout).toContain("Backend: cursor-agent (/usr/local/bin/cursor-agent)");
  });
});

describe("executeRun: nested run-plan inherits the driver backend (ADR 2026-12-19)", () => {
  const BACKEND_ENV = "AGENT_KIT_WORKER_BACKEND";
  const MODEL_ENV = "AGENT_KIT_WORKER_MODEL";
  async function queueRoot(roles?: unknown): Promise<string> {
    const root = await makeTempDir("agent-kit-run-inherit-");
    const dir = path.join(root, ".cursor", "commands");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "run-plan-all.md"), "---\nname: run-plan-all\n---\n\nQueue.\n");
    if (roles !== undefined) {
      await mkdir(path.join(root, ".cursor", "context"), { recursive: true });
      await writeFile(
        path.join(root, ".cursor", "context", "config.json"),
        JSON.stringify({ roles }),
      );
    }
    return root;
  }
  const whichBoth = async (bin: string) =>
    bin === "cursor-agent" || bin === "claude" ? `/usr/local/bin/${bin}` : null;
  /** A cursor-agent child that records the worker env it inherited at spawn time. */
  function recordingChild(seen: Array<Record<string, string | undefined>>) {
    return vi.fn(() => {
      seen.push({ backend: process.env[BACKEND_ENV], model: process.env[MODEL_ENV] });
      const ee = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        kill: () => boolean;
        pid: number;
      };
      ee.stdout = new EventEmitter();
      ee.stderr = new EventEmitter();
      ee.kill = () => true;
      ee.pid = 4343;
      queueMicrotask(() => ee.emit("close", 0));
      return ee as unknown as ReturnType<typeof spawn>;
    });
  }
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env[BACKEND_ENV];
    delete process.env[MODEL_ENV];
  });

  async function runAll(root: string, backend: string, model?: string) {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const seen: Array<Record<string, string | undefined>> = [];
    const spawnFn = recordingChild(seen);
    const r = await executeRun({
      slash: "run-plan-all",
      cwd: root,
      backend,
      ...(model ? { model } : {}),
      dryRun: false,
      maxTicks: 10,
      sleepSeconds: 5,
      plain: true,
      whichFn: whichBoth,
      spawnFn: spawnFn as unknown as typeof spawn,
    });
    return { r, seen };
  }

  it("a driver --backend flag reaches the agent env on a non-claude backend, and is restored after", async () => {
    const { r, seen } = await runAll(await queueRoot(), "cursor-agent", "gpt-5");
    expect(r.exitCode).toBe(0);
    expect(seen).toEqual([{ backend: "cursor-agent", model: "gpt-5" }]);
    expect(process.env[BACKEND_ENV]).toBeUndefined();
    expect(process.env[MODEL_ENV]).toBeUndefined();
  });

  it("a config-sourced or auto driver backend is not exported (auto only fills unset roles)", async () => {
    const fromConfig = await runAll(await queueRoot({ worker: { backend: "cursor-agent" } }), "");
    expect(fromConfig.seen).toEqual([{ backend: undefined, model: undefined }]);
    const fromAuto = await runAll(await queueRoot(), "auto");
    expect(fromAuto.seen).toEqual([{ backend: undefined, model: undefined }]);
  });

  const alias = (backend: string) =>
    executeRun({
      slash: "run-plan",
      cwd: "/tmp",
      backend,
      dryRun: true,
      maxTicks: 10,
      sleepSeconds: 5,
      whichFn: whichBoth,
    });

  it("a nested run-plan resolves the driver env before plan and config, and the flag before it", async () => {
    process.env[BACKEND_ENV] = "claude";
    const driven = await alias("");
    expect(driven.stdout).toContain(
      "alias agent-kit run-plan (backend claude at /usr/local/bin/claude, from driver)",
    );
    const flagged = await alias("cursor-agent");
    expect(flagged.stdout).toContain(
      "alias agent-kit run-plan (backend cursor-agent at /usr/local/bin/cursor-agent, from flag)",
    );
  });

  it("a driver env naming an unknown backend stops the nested run", async () => {
    process.env[BACKEND_ENV] = "gpt-cloud";
    const r = await alias("");
    expect(r.exitCode).toBe(1);
    expect(r.error).toMatch(/AGENT_KIT_WORKER_BACKEND must be a kit backend id/);
  });
});

describe("executeRun: named dispatch stops (usage limit, non-zero exit)", () => {
  /** Prompt text that names limits the way the L0 queue contract does (never a limit signal). */
  const LIMIT_PROSE = [
    "| API / usage hit limit (quota, rate-limit signal, Task dispatch failure, auto model switch) | Hard stop |",
    "Usage limit reached? Quota exceeded? Too many requests: stop and wait for the rate limit reset.",
  ].join("\n");
  /** The real cursor-agent stderr line from the 2026-11-27 consumer runs (exit 1, no result event). */
  const CURSOR_LIMIT_LINE =
    "ActionRequiredError: You've hit your usage limit Get Cursor Pro for more Agent usage, unlimited Tab, and more.";

  /** A cursor-agent child: echoes its prompt as a JSON `user` event, then the scripted output. */
  function cursorChild(input: { exitCode: number; stdout?: string[]; stderr?: string[] }) {
    return vi.fn((_cmd: string, args: string[], _opts: unknown) => {
      const ee = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        kill: () => boolean;
        pid: number;
      };
      ee.stdout = new EventEmitter();
      ee.stderr = new EventEmitter();
      ee.kill = () => true;
      ee.pid = 4242;
      const prompt = args.at(-1) ?? "";
      queueMicrotask(() => {
        ee.stdout.emit(
          "data",
          Buffer.from(
            `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: prompt }] } })}\n`,
          ),
        );
        for (const chunk of input.stdout ?? []) ee.stdout.emit("data", Buffer.from(chunk));
        for (const chunk of input.stderr ?? []) ee.stderr.emit("data", Buffer.from(chunk));
        ee.emit("close", input.exitCode);
      });
      return ee as unknown as ReturnType<typeof spawn>;
    });
  }

  let logs: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    logs = [];
  });
  const capture = () =>
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });

  async function dispatch(spawnFn: ReturnType<typeof cursorChild>, body?: string) {
    const root = await fixtureRoot();
    if (body !== undefined) {
      await writeFile(path.join(root, ".cursor", "commands", "backlog-add.md"), body, "utf8");
    }
    capture();
    const result = await executeRun({
      slash: "backlog-add",
      cwd: root,
      backend: "cursor-agent",
      dryRun: false,
      maxTicks: 10,
      sleepSeconds: 5,
      plain: true,
      whichFn: whichCursor,
      spawnFn: spawnFn as unknown as typeof spawn,
    });
    return { root, result };
  }

  it("cursor-agent usage limit on stderr: the tick loop's stop line with the log path and the --backend hint; exit code unchanged", async () => {
    const spawnFn = cursorChild({ exitCode: 1, stderr: [`${CURSOR_LIMIT_LINE}\n`] });
    const { result } = await dispatch(spawnFn);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(result.exitCode).toBe(1);
    expect(result.error).toBeUndefined();
    const stop = logs.filter((l) => l.includes("stopped on a usage limit"));
    expect(stop).toHaveLength(1);
    expect(stop[0]).toMatch(
      /^cursor-agent stopped on a usage limit \(ActionRequiredError: You've hit your usage limit Get Cursor Pro for more Agent usage, unlimited Tab, and more\.\) - stopping\. The plan is unchanged: run again after the reset, or with --backend <other>\. See log: \.cursor\/loop-logs\/run-\d{8}-\d{9}\.log$/,
    );
    expect(logs.some((l) => l.includes("exited with code"))).toBe(false);
  });

  it("a non-zero exit without a limit prints `<backend> exited with code N; see log` (prompt text naming limits is never scanned)", async () => {
    // A prompt that names usage and rate limits, echoed by the child as a JSON `user` event.
    const spawnFn = cursorChild({ exitCode: 2, stderr: ["Error: connection reset\n"] });
    const { result } = await dispatch(spawnFn, `---\nname: backlog-add\n---\n\n${LIMIT_PROSE}`);
    expect(result.exitCode).toBe(2);
    expect(logs.some((l) => l.includes("usage limit"))).toBe(false);
    const stop = logs.filter((l) => l.includes("exited with code"));
    expect(stop).toEqual([
      expect.stringMatching(
        /^cursor-agent exited with code 2; see log: \.cursor\/loop-logs\/run-.*\.log$/,
      ),
    ]);
  });

  it("an exit 0 run prints nothing new, even when the prompt names limits", async () => {
    const spawnFn = cursorChild({
      exitCode: 0,
      stdout: [
        `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" })}\n`,
      ],
    });
    const { result } = await dispatch(spawnFn, `---\nname: backlog-add\n---\n\n${LIMIT_PROSE}`);
    expect(result.exitCode).toBe(0);
    expect(logs.some((l) => /usage limit|exited with code/.test(l))).toBe(false);
  });

  /** `--backend local` with a model that went away: the run is a fake, the probe names it. */
  async function dispatchLocal(run: () => Promise<{ exitCode: number }>, slash = "backlog-add") {
    const root = await fixtureRoot();
    await writeFile(path.join(root, ".cursor", "commands", `${slash}.md`), "# Command\n");
    capture();
    return executeRun({
      slash,
      cwd: root,
      backend: "local",
      model: "omarchy:q",
      dryRun: false,
      maxTicks: 10,
      sleepSeconds: 5,
      plain: true,
      whichFn: async (bin: string) => (bin === "pi" ? "/fake/bin/pi" : null),
      localBackend: {
        id: "local",
        resolve: async () => "/fake/bin/pi",
        unavailable: async () => "omarchy:q is stopped",
        run,
      },
    });
  }

  it("run-plan-all passes its lease session and worker over inherited values, and restores them", async () => {
    vi.stubEnv("MISSIONKIT_QUEUE_LEASE_SESSION", "s-outside");
    vi.stubEnv("MISSIONKIT_WORKER_BACKEND", "codex");
    vi.stubEnv("MISSIONKIT_WORKER_MODEL", "outside");
    const seen: Array<string | undefined> = [];
    const result = await dispatchLocal(async () => {
      seen.push(
        readKitEnv("QUEUE_LEASE_SESSION"),
        readKitEnv("WORKER_BACKEND"),
        readKitEnv("WORKER_MODEL"),
      );
      return { exitCode: 0 };
    }, "run-plan-all");
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/), "local", "omarchy:q"]);
    expect(process.env.MISSIONKIT_QUEUE_LEASE_SESSION).toBe("s-outside");
    expect(process.env.MISSIONKIT_WORKER_BACKEND).toBe("codex");
    expect(process.env.MISSIONKIT_WORKER_MODEL).toBe("outside");
    vi.unstubAllEnvs();
  });

  it("local model gone after a failed session: the model-unavailable line, exit code unchanged", async () => {
    const result = await dispatchLocal(async () => ({ exitCode: 1 }));
    expect(result.exitCode).toBe(1);
    const stop = logs.filter((l) => l.startsWith("local model unavailable"));
    expect(stop).toHaveLength(1);
    expect(stop[0]).toMatch(
      /^local model unavailable \(omarchy:q is stopped\) - stopping\. The plan is unchanged: start the model again \(`agent-kit models` shows its state\), then run again; the run never moves to another engine\. See log: \.cursor\/loop-logs\/run-.*\.log$/,
    );
    expect(logs.some((l) => l.includes("exited with code"))).toBe(false);
  });

  it("local model gone at start: the error carries the model-unavailable line (exit 1)", async () => {
    const result = await dispatchLocal(async () => {
      throw new Error("local backend: omarchy:q is not listed on this machine");
    });
    expect(result.exitCode).toBe(1);
    expect(result.error).toContain("local model unavailable (omarchy:q is stopped)");
  });
});
