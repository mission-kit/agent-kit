import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { runCommand } from "citty";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeCountdown, type JobHandle, type SpawnJob } from "../commands/countdown.js";
import { executeRun } from "../commands/run.js";
import { runPlanCommand } from "../commands/run-plan.js";
import { makeTempDir } from "../test-support/temp-dir.js";
import type { AgentBackend, BackendId, BackendRunOptions } from "./backends.js";
import { detectAgentBackend } from "./detect.js";
import type { LocalModelsReport } from "./local-models.js";
import { claimLocalRun, otherLocalRun } from "./local-runs.js";
import {
  CLAUDE_SUBAGENT_MODEL_ENV,
  describeTierRoles,
  type ModelRoles,
  parseModelRoles,
  parseTierRolesLine,
  resolveSubworkerModel,
  resolveWorkerRole,
  type TierMap,
  workerUsesTiers,
} from "./model-roles.js";
import { runPlanLoop } from "./run-loop.js";
import {
  chooseTier,
  countTrackedFiles,
  LEAVE_LOCAL_ASK_ID,
  readTodoTierSignals,
  resolveConfirmedPick,
  type TierDeps,
  TierRouter,
  WAIT_LABEL,
} from "./tier-routing.js";

const LOCAL = "omarchy:tiny";
const LIMIT_LINE = JSON.stringify({
  type: "rate_limit_event",
  rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: 1791500000 },
});

const which =
  (...bins: string[]) =>
  async (bin: string) =>
    bins.includes(bin) ? `/fake/${bin}` : null;

function localReport(state: "running" | "not-fit" | null): LocalModelsReport {
  return {
    schemaVersion: 1,
    models: state
      ? [
          {
            id: LOCAL,
            label: "tiny",
            source: "omarchy",
            endpoint: "http://127.0.0.1:1/v1",
            state,
            runnable: state === "running",
            ...(state === "not-fit" ? { reason: "needs more memory" } : {}),
          },
        ]
      : [],
    sources: [],
    pi: { found: true },
  } as LocalModelsReport;
}

/** Every boundary faked: no PATH lookup, no grok, no local server. */
function deps(over: TierDeps = {}): TierDeps {
  return {
    whichFn: which("claude", "cursor-agent", "grok", "pi", "codex", "ori"),
    countFiles: async (_root, scope) => (scope.includes("big/**") ? 212 : scope.length),
    grokTrustFn: async () => ({ trusted: true }),
    localModels: async () => localReport("running"),
    localBusy: () => null,
    ...over,
  };
}

const todo = (id: string, fields: string, status = "pending") =>
  `  - id: ${id}\n    status: ${status}\n${fields}`;
const DOCS = "    worker_type: docs-repo\n    max_ticks: 1\n";
const BIG = '    worker_type: cli-product\n    read_scope: ["big/**"]\n';
const planOf = (...todos: string[]) => `---\nname: T\ntodos:\n${todos.join("")}---\n`;

const MAP: TierMap = {
  light: [{ backend: "claude", model: "haiku", subworker: "haiku" }],
  standard: [{ backend: "claude", model: "sonnet" }],
  heavy: [
    { backend: "claude", model: "opus", subworker: "sonnet" },
    { backend: "grok", model: "grok-build" },
  ],
};
const LOCAL_FIRST: TierMap = {
  light: [
    { backend: "local", model: LOCAL },
    { backend: "claude", model: "haiku" },
  ],
};

describe("roles.tiers parsing", () => {
  it("reads a single object as a one-entry list, and an empty map as no map", () => {
    expect(parseModelRoles({ tiers: { light: { backend: "Claude", model: "haiku" } } })).toEqual({
      ok: true,
      roles: { tiers: { light: [{ backend: "claude", model: "haiku" }] } },
    });
    expect(parseModelRoles({ tiers: {} })).toEqual({ ok: true, roles: {} });
  });

  it.each([
    [[]],
    [{ huge: { backend: "claude" } }],
    [{ light: [] }],
    [{ light: "claude" }],
    [{ light: { backend: "auto" } }],
    [{ light: { model: "haiku" } }],
    [{ light: { backend: "claude", model: "a b" } }],
    [{ light: { backend: "claude", subworker: "a b" } }],
    [{ light: { backend: "claude", cost: 1 } }],
    [{ light: { backend: "local" } }],
  ])("a malformed map is an error: %j", (tiers) => {
    expect(parseModelRoles({ tiers }).ok).toBe(false);
  });
});

describe("tier signals", () => {
  it("reads the next open to-do only, with inline and block read_scope", () => {
    const text = planOf(
      todo("a", BIG, "completed"),
      todo("b", '    worker_type: "docs"\n    read_scope: ["docs/a.md", src/x.ts]\n'),
      todo("c", "    tier: heavy\n"),
    );
    expect(readTodoTierSignals(text)).toEqual({
      workerType: "docs",
      readScope: ["docs/a.md", "src/x.ts"],
    });
    expect(
      readTodoTierSignals(
        planOf(todo("a", "    read_scope:\n      - docs/**\n      - 'x y.md'\n    tier: light\n")),
      ),
    ).toEqual({ tier: "light", readScope: ["docs/**", "x y.md"] });
    expect(readTodoTierSignals(planOf(todo("a", DOCS, "completed")))).toBeNull();
  });

  it.each([
    [{ readScope: [], tier: "light", maxTicks: 9 }, 500, "light"],
    [{ readScope: [], maxTicks: 3 }, 0, "heavy"],
    [{ readScope: ["x"] }, 150, "heavy"],
    [{ readScope: ["x"] }, 149, "standard"],
    [{ readScope: ["x"], workerType: "docs" }, 20, "light"],
    [{ readScope: ["x"], workerType: "docs" }, 21, "standard"],
    [{ readScope: ["x"], workerType: "docs", maxTicks: 2 }, 1, "standard"],
    [{ readScope: ["x"], workerType: "docs" }, null, "standard"],
    [{ readScope: [], workerType: "code" }, 0, "standard"],
    [null, null, "standard"],
  ])("%j with %s files is %s", (signals, files, tier) => {
    expect(chooseTier(signals, files)).toMatchObject({ ok: true, tier });
  });

  it("an unknown to-do tier is an error, not a default", () => {
    expect(chooseTier({ tier: "huge", readScope: [] }, 0).ok).toBe(false);
  });

  it("counts tracked files once across globs and never untracked ones", async () => {
    const root = await makeTempDir("agent-kit-tier-git-");
    await mkdir(path.join(root, "docs", "deep"), { recursive: true });
    for (const f of ["docs/a.md", "docs/deep/b.md", "c.md", "untracked.md"]) {
      await writeFile(path.join(root, f), "x");
    }
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "docs", "c.md"], { cwd: root });
    expect(await countTrackedFiles(root, ["docs/**", "docs/a.md", "*.md"])).toBe(3);
    expect(await countTrackedFiles(root, [])).toBe(0);
    expect(await countTrackedFiles(await makeTempDir("agent-kit-tier-nogit-"), ["*"])).toBeNull();
  });
});

describe("precedence", () => {
  const roles: ModelRoles = { tiers: MAP };
  const uses = (input: Partial<Parameters<typeof resolveWorkerRole>[0]>) =>
    workerUsesTiers(resolveWorkerRole({ roles, defaultBackend: "auto", ...input }), roles);

  it("explicit backends and models win; auto fills the rest", () => {
    expect(uses({})).toBe(true);
    expect(uses({ flagBackend: "auto" })).toBe(true);
    expect(uses({ flagBackend: "claude" })).toBe(false);
    expect(uses({ driver: { backend: "codex" } })).toBe(false);
    expect(uses({ plan: { workerBackend: "grok" } })).toBe(false);
    expect(uses({ roles: { ...roles, worker: { backend: "claude" } } })).toBe(false);
    expect(uses({ flagModel: "opus" })).toBe(false);
    expect(uses({ plan: { workerBackend: "auto", workerModel: "opus" } })).toBe(false);
  });

  it("subworker auto: warning without a map, the tier's field with one", () => {
    const auto: ModelRoles = { subworker: { model: "auto" } };
    const today =
      "subworker model auto is reserved and not implemented yet (auto tier routing); no subworker model set";
    expect(resolveSubworkerModel({ backend: "claude", roles: auto })).toEqual({ warning: today });
    expect(
      resolveSubworkerModel({ backend: "claude", roles: auto, tier: { tier: "light" } }).warning,
    ).toContain(today);
    expect(
      resolveSubworkerModel({
        backend: "claude",
        roles: auto,
        tier: { tier: "light", model: "haiku" },
      }),
    ).toEqual({ model: "haiku", source: "tier light" });
    expect(
      resolveSubworkerModel({
        backend: "claude",
        roles: { subworker: { model: "opus" } },
        tier: { tier: "light", model: "haiku" },
      }),
    ).toEqual({ model: "opus", source: "config" });
  });
});

describe("TierRouter", () => {
  const pick = (tiers: TierMap, plan: string | null, over?: TierDeps) =>
    new TierRouter("/w", tiers, deps(over)).pick(plan);

  it("docs-only runs light, a large read_scope runs heavy, no to-do runs standard", async () => {
    expect(await pick(MAP, planOf(todo("a", DOCS)))).toMatchObject({
      kind: "run",
      tier: "light",
      model: "haiku",
    });
    expect(await pick(MAP, planOf(todo("a", BIG)))).toMatchObject({
      tier: "heavy",
      signal: "read_scope 212 files",
      model: "opus",
    });
    expect(await pick(MAP, null)).toMatchObject({ tier: "standard", model: "sonnet" });
  });

  it("an unavailable candidate gives way to the next one of the list", async () => {
    const heavy = planOf(todo("a", BIG));
    expect(await pick(MAP, heavy, { whichFn: which("grok", "cursor-agent") })).toMatchObject({
      kind: "run",
      backend: "grok",
      fallbackFrom: "claude/opus: backend-unavailable",
    });
    // An untrusted grok workspace is unavailable: at the start the detect order breaks the tie.
    const tie = await pick(MAP, heavy, {
      whichFn: which("grok", "cursor-agent"),
      grokTrustFn: async () => ({ trusted: false }),
    });
    expect(tie).toMatchObject({ kind: "run", backend: "cursor-agent" });
    expect(tie).toHaveProperty("warning", expect.stringContaining("not trusted"));
  });

  it("an unmapped tier uses the detect order at the start only", async () => {
    const router = new TierRouter("/w", { heavy: MAP.heavy }, deps());
    const docs = planOf(todo("a", DOCS));
    expect(await router.pick(docs)).toMatchObject({ kind: "run", backend: "cursor-agent" });
    router.tickStarted();
    expect(await router.pick(docs)).toMatchObject({ kind: "stop" });
  });

  it("never reaches a backend that the list does not name", async () => {
    const heavy = planOf(todo("a", BIG));
    const paidOnly = { whichFn: which("grok", "codex", "ori", "pi") };
    expect(await pick({ heavy: [{ backend: "claude" }] }, heavy, paidOnly)).toMatchObject({
      kind: "stop",
    });
    for (const backend of ["local", "openrouter"] as const) {
      const list: TierMap = { heavy: [{ backend, model: LOCAL }] };
      expect(await pick(list, heavy, { whichFn: which("claude") })).toMatchObject({ kind: "stop" });
    }
    const router = new TierRouter("/w", { heavy: [{ backend: "claude" }] }, deps());
    router.tickStarted();
    router.markLost("claude", "usage-limit");
    expect(await router.pick(heavy)).toMatchObject({ kind: "stop" });
  });

  it.each<[string, TierDeps]>([
    ["pi missing", { whichFn: which("claude") }],
    ["not fit", { localModels: async () => localReport("not-fit") }],
    ["not listed", { localModels: async () => localReport(null) }],
    ["another run uses it", { localBusy: () => 4242 }],
  ])("local unavailable (%s) asks instead of switching", async (_name, over) => {
    expect(await pick(LOCAL_FIRST, planOf(todo("a", DOCS)), over)).toMatchObject({
      kind: "ask",
      backend: "claude",
      local: { backend: "local" },
    });
  });

  it("the local-run marker names a live other process only", async () => {
    const dir = await makeTempDir("agent-kit-local-runs-");
    claimLocalRun(dir);
    expect(otherLocalRun(dir)).toBeNull();
    const dead = path.join(dir, "999999999.json");
    await writeFile(dead, "{}");
    expect(otherLocalRun(dir)).toBeNull();
    // A marker whose process is gone is removed.
    await expect(readFile(dead)).rejects.toThrow("ENOENT");
    await writeFile(path.join(dir, `${process.ppid}.json`), "{}");
    expect(otherLocalRun(dir)).toBe(process.ppid);
  });

  it("never writes the marker through a link left in a shared directory", async () => {
    const dir = await makeTempDir("agent-kit-local-runs-link-");
    const target = path.join(dir, "target.txt");
    await writeFile(target, "keep");
    await symlink(target, path.join(dir, `${process.pid}.json`));
    claimLocalRun(dir);
    expect(await readFile(target, "utf8")).toBe("keep");
  });
});

describe("the question before leaving the local model", () => {
  const plan = async () => planOf(todo("a", DOCS));
  const gone = { localModels: async () => localReport(null) };

  it.each([
    ["prompt", false],
    ["off", true],
  ] as const)("policy %s without a reply channel stops", async (policy, isTTY) => {
    const said: string[] = [];
    const out = await resolveConfirmedPick(new TierRouter("/w", LOCAL_FIRST, deps(gone)), plan, {
      policy,
      isTTY,
      say: (l) => said.push(l),
      readAnswer: async () => {
        throw new Error("must not read");
      },
    });
    expect(out).toMatchObject({ kind: "unconfirmed", stop: { askId: LEAVE_LOCAL_ASK_ID } });
    expect(said.join("\n")).toContain("claude/haiku; it spends the claude account");
  });

  it("a driver is offered no Wait: it has no time limit and needs a terminal", async () => {
    const out = await resolveConfirmedPick(new TierRouter("/w", LOCAL_FIRST, deps(gone)), plan, {
      policy: "driver",
      isTTY: true,
      say: () => {},
      write: () => {},
      readAnswer: async (gate) => {
        expect(gate.labels).toEqual(["Switch to claude/haiku for this run", "Stop"]);
        return { kind: "line", text: "2" };
      },
    });
    expect(out).toMatchObject({ kind: "unconfirmed" });
  });

  it("Wait says how to leave and probes until the model can run; free text and Stop never switch", async () => {
    const said: string[] = [];
    let probes = 0;
    const router = new TierRouter(
      "/w",
      LOCAL_FIRST,
      deps({ localModels: async () => localReport(++probes > 3 ? "running" : null) }),
    );
    const ask = (text: string, r: TierRouter) =>
      resolveConfirmedPick(r, plan, {
        policy: "prompt",
        isTTY: true,
        say: (l) => said.push(l),
        write: () => {},
        sleep: async () => {},
        readAnswer: async (gate) => {
          expect(gate.labels).toEqual(["Switch to claude/haiku for this run", WAIT_LABEL, "Stop"]);
          return { kind: "line", text };
        },
      });
    expect(await ask("2", router)).toMatchObject({ kind: "run", pick: { backend: "local" } });
    expect(said.join("\n")).toContain("no time limit. Ctrl+C stops the run.");
    for (const text of ["3", "something else"]) {
      expect(await ask(text, new TierRouter("/w", LOCAL_FIRST, deps(gone)))).toMatchObject({
        kind: "unconfirmed",
      });
    }
  });
});

/** A plan loop on fake backends; `script` decides how each session ends. */
async function loop(opts: {
  tiers: TierMap;
  plan: string;
  routed?: boolean;
  roles?: ModelRoles;
  over?: TierDeps;
  answers?: string[];
  noHitl?: boolean;
  script?: (id: BackendId, n: number) => "ok" | "limit" | "gone";
}) {
  const root = await makeTempDir("agent-kit-tier-loop-");
  await mkdir(path.join(root, ".cursor", "plans"), { recursive: true });
  const plan = path.join(root, ".cursor", "plans", "tier.plan.md");
  await writeFile(plan, opts.plan);
  const ran: { id: BackendId; model?: string; env?: NodeJS.ProcessEnv }[] = [];
  let localGone = false;
  const backendFor = (id: BackendId): AgentBackend => ({
    id,
    resolve: async () => `/fake/${id}`,
    ...(id === "local" ? { unavailable: async () => (localGone ? "server stopped" : null) } : {}),
    run: async (o: BackendRunOptions) => {
      ran.push({ id, model: o.model, env: o.env });
      const end = opts.script?.(id, ran.length) ?? "ok";
      await writeFile(o.logPath, end === "limit" ? `${LIMIT_LINE}\n` : "");
      if (end !== "ok") {
        localGone = end === "gone";
        return { exitCode: 1 };
      }
      const text = await readFile(plan, "utf8");
      const next = text.replace("status: pending", "status: completed");
      await writeFile(plan, next);
      return {
        exitCode: 0,
        lastResult: {
          resultText: `LOOP_TICK_RESULT: ${next.includes("status: pending") ? "continue" : "stop - plan exhausted"}`,
          assistantTexts: [],
          isError: false,
          subtype: "success",
          errors: [],
          backgroundTasks: 0,
        },
      };
    },
  });
  const router = new TierRouter(root, opts.tiers, deps(opts.over));
  const input = new PassThrough();
  let out = "";
  const answers = [...(opts.answers ?? [])];
  const code = await runPlanLoop({
    root,
    maxTicks: 5,
    sleepSeconds: 0,
    dryRun: false,
    noHitl: opts.noHitl,
    backend: backendFor("claude"),
    roles: {
      roles: { tiers: opts.tiers, ...opts.roles },
      backendSource: "default",
      tier: { router, routed: opts.routed ?? true, backendFor },
    },
    events: {
      input,
      writeErr: () => {},
      write: (t) => {
        out += t;
        if (!t.includes('"type":"hitl_gate"')) return;
        const label = answers.shift();
        const gate = JSON.parse(t) as { askId: string; labels: string[] };
        input.write(
          `${JSON.stringify({ type: "hitl_reply", askId: gate.askId, reply: gate.labels.indexOf(label ?? "") + 1 })}\n`,
        );
      },
    },
  });
  const events = out
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { type: string; message?: string; reason?: string });
  return {
    code,
    ran,
    events,
    logs: events.filter((e) => e.type === "log").map((e) => String(e.message)),
    end: events.find((e) => e.type === "run_end")?.reason,
  };
}

describe("run-plan loop with a tier map", () => {
  const SWITCH = "Switch to claude/haiku for this run";

  it("each tick runs its own tier, worker and subworker, and logs both", async () => {
    const r = await loop({
      tiers: MAP,
      plan: planOf(todo("a", DOCS), todo("b", BIG)),
      roles: { subworker: { model: "auto" } },
    });
    expect(r.code).toBe(0);
    expect(r.ran.map((x) => [x.id, x.model, x.env?.[CLAUDE_SUBAGENT_MODEL_ENV]])).toEqual([
      ["claude", "haiku", "haiku"],
      ["claude", "opus", "sonnet"],
    ]);
    expect(r.logs).toContain(
      "roles: worker claude/haiku (tier light: worker_type docs-repo, read_scope 0 files), subworker haiku (tier light)",
    );
    expect(r.logs).toContain(
      "roles: worker claude/opus (tier heavy: read_scope 212 files), subworker sonnet (tier heavy)",
    );
  });

  it("an explicit worker keeps its backend; only subworker auto reads the tier", async () => {
    const r = await loop({
      tiers: MAP,
      plan: planOf(todo("a", BIG)),
      routed: false,
      roles: { subworker: { model: "auto" } },
    });
    expect(r.ran).toMatchObject([
      { id: "claude", model: undefined, env: { [CLAUDE_SUBAGENT_MODEL_ENV]: "sonnet" } },
    ]);
  });

  it("a usage limit moves the same to-do along the list, then stops when it is exhausted", async () => {
    const moved = await loop({
      tiers: MAP,
      plan: planOf(todo("a", BIG)),
      script: (id) => (id === "claude" ? "limit" : "ok"),
    });
    expect(moved.ran.map((x) => `${x.id}/${x.model}`)).toEqual(["claude/opus", "grok/grok-build"]);
    expect(moved.logs).toContain(
      "fallback: claude/opus: usage-limit; next tick runs on grok/grok-build (tier heavy fallback; spends the grok account)",
    );
    const dry = await loop({ tiers: MAP, plan: planOf(todo("a", BIG)), script: () => "limit" });
    expect(dry.ran.map((x) => x.id)).toEqual(["claude", "grok"]);
    expect(dry.end).toBe("usage-limit: grok");
  });

  it("between ticks: local gone asks, one yes covers the run", async () => {
    const r = await loop({
      tiers: LOCAL_FIRST,
      plan: planOf(todo("a", DOCS), todo("b", DOCS)),
      answers: [SWITCH],
      script: (id) => (id === "local" ? "gone" : "ok"),
    });
    expect(r.ran.map((x) => x.id)).toEqual(["local", "claude", "claude"]);
    expect(r.events.filter((e) => e.type === "hitl_gate")).toHaveLength(1);
    expect(r.logs.find((l) => l.startsWith("fallback: local model unavailable"))).toContain(
      "confirmed: next tick runs on claude/haiku (tier light fallback; spends the claude account)",
    );
  });

  it("no reply channel: local gone stops, at the start and between ticks", async () => {
    const plan = planOf(todo("a", DOCS));
    const start = await loop({
      tiers: LOCAL_FIRST,
      plan,
      noHitl: true,
      over: { localModels: async () => localReport(null) },
    });
    const mid = await loop({ tiers: LOCAL_FIRST, plan, noHitl: true, script: () => "gone" });
    expect(start.ran).toEqual([]);
    expect(mid.ran.map((x) => x.id)).toEqual(["local"]);
    for (const r of [start, mid]) {
      expect(r.code).toBe(4);
      expect(r.end).toContain("backend-unavailable: local");
      expect(r.end).toContain(LEAVE_LOCAL_ASK_ID);
    }
  });
});

describe("commands", () => {
  const savedPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = savedPath;
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  async function repo(roles: unknown, plan = planOf(todo("a", DOCS))) {
    const root = await makeTempDir("agent-kit-tier-cmd-");
    await mkdir(path.join(root, ".cursor", "plans"), { recursive: true });
    await mkdir(path.join(root, ".cursor", "context"), { recursive: true });
    await writeFile(path.join(root, ".cursor", "plans", "tier.plan.md"), plan);
    await writeFile(
      path.join(root, ".cursor", "context", "config.json"),
      JSON.stringify(roles === undefined ? {} : { roles }),
    );
    return root;
  }

  it("without a map, auto is the detect order on both commands, as before", async () => {
    const bins = await makeTempDir("agent-kit-tier-bin-");
    for (const bin of ["claude", "grok"]) {
      await writeFile(path.join(bins, bin), "#!/bin/sh\nexit 1\n");
      await chmod(path.join(bins, bin), 0o755);
    }
    const seen: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l) => void seen.push(String(l)));
    for (const present of [
      ["cursor-agent", "claude"],
      ["claude", "grok"],
    ]) {
      const today = await detectAgentBackend("auto", which(...present));
      expect(today.ok).toBe(true);
      const outputs = new Set<string>();
      for (const roles of [undefined, { subworker: { model: "auto" } }, { tiers: {} }]) {
        const r = await executeRun({
          slash: "run-plan",
          cwd: await repo(roles),
          backend: "auto",
          dryRun: true,
          maxTicks: 1,
          sleepSeconds: 0,
          whichFn: which(...present),
        });
        outputs.add(String(r.stdout));
      }
      expect(outputs.size).toBe(1);
      expect([...outputs][0]).toContain(`(backend ${today.ok ? today.id : ""} at`);
    }
    process.env.PATH = `${bins}:${savedPath}`;
    const run = async (roles: unknown, ...flags: string[]) => {
      seen.length = 0;
      await runCommand(runPlanCommand, {
        rawArgs: ["--cwd", await repo(roles), "--dry-run", ...flags],
      });
      return seen.find((l) => l.startsWith("Backend:"));
    };
    expect(await run(undefined)).toBe("Backend: cursor-agent (default)");
    expect(await run({ tiers: MAP })).toContain("Backend: claude (roles.tiers");
    expect(await run({ tiers: MAP }, "--backend", "codex")).toBe("Backend: codex (flag)");
    expect(await run({ tiers: MAP, worker: { model: "x" } })).toBe(
      "Backend: cursor-agent (default)",
    );
  });

  it("other slashes use the standard tier; a malformed map stops them", async () => {
    const run = (cwd: string) =>
      executeRun({
        slash: "run-plan-all",
        cwd,
        backend: "",
        dryRun: true,
        maxTicks: 1,
        sleepSeconds: 0,
        tierDeps: deps(),
      });
    const seen: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l) => void seen.push(String(l)));
    await run(await repo({ tiers: MAP }));
    expect(seen).toContain("roles: worker claude/sonnet (tier standard: no to-do)");
    const bad = await run(await repo({ tiers: { light: { backend: "auto" } } }));
    expect(bad).toMatchObject({ exitCode: 1, error: expect.stringContaining("roles.tiers") });
  });

  it("run-plan-all driver: local gone asks before the session starts", async () => {
    const root = await repo({ tiers: { standard: LOCAL_FIRST.light } });
    await mkdir(path.join(root, ".cursor", "commands"), { recursive: true });
    await writeFile(path.join(root, ".cursor", "commands", "run-plan-all.md"), "# queue\n");
    const session = async (reply: number | null) => {
      const spawned: string[] = [];
      const input = new PassThrough();
      let out = "";
      const r = await executeRun({
        slash: "run-plan-all",
        cwd: root,
        backend: "auto",
        dryRun: false,
        maxTicks: 1,
        sleepSeconds: 0,
        noHitl: reply === null,
        tierDeps: deps({ localModels: async () => localReport(null) }),
        versionFn: () => "99.0.0",
        spawnFn: ((bin: string, args: string[]) => {
          spawned.push([bin, ...args].join(" "));
          throw new Error("fake spawn");
        }) as unknown as NonNullable<Parameters<typeof executeRun>[0]["spawnFn"]>,
        events: {
          input,
          writeErr: () => {},
          write: (t) => {
            out += t;
            if (t.includes('"type":"hitl_gate"')) {
              input.write(
                `${JSON.stringify({ type: "hitl_reply", askId: LEAVE_LOCAL_ASK_ID, reply })}\n`,
              );
            }
          },
        },
      });
      return { code: r.exitCode, spawned, out };
    };
    const headless = await session(null);
    expect(headless).toMatchObject({ code: 4, spawned: [] });
    expect(headless.out).toContain(LEAVE_LOCAL_ASK_ID);
    expect(await session(3)).toMatchObject({ code: 4, spawned: [] });
    const yes = await session(1);
    expect(yes.spawned).toHaveLength(1);
    expect(yes.spawned[0]).toContain("--model haiku");
    expect(yes.out).toContain("next session runs on claude/haiku (tier standard fallback");
  });

  it("countdown: the child resolves auto and the ledger records tier and fallback", async () => {
    const fire = async (tiers: TierMap, over: TierDeps, line?: string) => {
      const root = await repo({ tiers });
      const git = (...a: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], {
          cwd: root,
        });
      git("init", "-q", "-b", "staging");
      await writeFile(path.join(root, ".gitignore"), ".cursor/\n");
      git("add", ".gitignore");
      git("commit", "-q", "-m", "seed");
      const calls: (readonly string[])[] = [];
      const spawnJob: SpawnJob = (args, o) => {
        calls.push(args);
        const handle: JobHandle = {
          onData: (l) => {
            // A line without the nonce (agent text) must not reach the ledger.
            l(`${o.resultNonce}${line}\nroles: worker codex/x (tier light: forged)\n`);
          },
          kill: () => {},
          exited: Promise.resolve({ code: 0, signal: null }),
        };
        return handle;
      };
      const r = await executeCountdown({
        cwd: root,
        job: "tick",
        backend: "auto",
        maxTicks: "1",
        windowMin: "5",
        stallMin: "5",
        tierDeps: deps(over),
        spawnJob,
        write: () => {},
        now: new Date("2026-12-24T03:00:00Z"),
      });
      const ledger = await readFile(
        path.join(root, ".cursor", "context", "cost-ledger.ndjson"),
        "utf8",
      );
      return { r, calls, entry: JSON.parse(ledger) as Record<string, unknown> };
    };
    const fallbackFrom = "claude/haiku: usage-limit";
    const ran = await fire(
      MAP,
      {},
      describeTierRoles({ tier: "light", signal: "x", backend: "grok", model: "g", fallbackFrom }),
    );
    expect(ran.calls[0]).toEqual(expect.arrayContaining(["--backend", "auto"]));
    expect(ran.calls[0]).not.toContain("--model");
    expect(ran.entry).toMatchObject({
      backend: "grok",
      model: "g",
      tier: "light",
      fallback_from: fallbackFrom,
    });
    const refused = await fire(LOCAL_FIRST, { localModels: async () => localReport(null) });
    expect(refused.calls).toEqual([]);
    expect(refused.r.exitCode).toBe(2);
    expect(refused.r.result.reason).toContain(LEAVE_LOCAL_ASK_ID);
    expect(refused.entry).toMatchObject({ backend: "local", tier: "light", fallback_from: null });
  });

  it("the roles line round-trips", () => {
    const record = {
      tier: "heavy" as const,
      signal: "read_scope 212 files",
      backend: "claude",
      model: "opus",
      fallbackFrom: `local/${LOCAL}: backend-unavailable`,
    };
    const line = describeTierRoles(record, { model: "sonnet", source: "tier heavy" });
    expect(parseTierRolesLine(line)).toEqual(record);
    expect(parseTierRolesLine("roles: worker claude (flag), model opus (flag)")).toBeNull();
  });
});
