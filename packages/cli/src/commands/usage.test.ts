import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeProjectSlug } from "../../../../dashboard/lib/chat-sessions.mjs";
import { makeTempDirSync } from "../test-support/temp-dir.js";
import { listPrices } from "../usage/list-prices.js";
import { collectUsage } from "../usage/transcript-usage.js";
import { WORKER_TODOS_RELPATH } from "../usage/worker-todos.js";
import { CLI_HELP_GROUPS } from "../welcome/help-groups.js";
import { renderUsage, usageCommand } from "./usage.js";

// Synthetic records in the shape Claude Code 2.1.x writes. No real transcript.
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const WORKSPACE = "/work/demo";
const PRIVATE = "PRIVATE-TEXT";

/** One `usage.iterations` entry with the token counts of a usage object. */
function iteration(type: string, usage: Record<string, unknown>, model?: string) {
  const { service_tier: _tier, speed: _speed, iterations: _iterations, ...counts } = usage;
  return { type, ...counts, ...(model ? { model } : {}) };
}

/** `usage` of a call with two executor requests around one advisor request. */
function advised(advisor: Record<string, unknown> = {}, type = "advisor_message") {
  const second = { ...USAGE, cache_read_input_tokens: 1300 };
  return {
    input_tokens: 20,
    cache_read_input_tokens: 2300,
    cache_creation_input_tokens: 600,
    // As written by Claude Code: the split of the first request only.
    cache_creation: USAGE.cache_creation,
    output_tokens: 100,
    iterations: [
      iteration("message", USAGE),
      {
        ...iteration(type, USAGE, "claude-fable-5-2"),
        input_tokens: 5000,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: 700,
        ...advisor,
      },
      iteration("message", second),
    ],
  };
}

interface RecordOptions {
  id?: string;
  session?: string;
  agent?: string;
  model?: string;
  at?: string;
  usage?: Record<string, unknown>;
  /** Top-level fields to add or, with undefined, to drop. */
  extra?: Record<string, unknown>;
}

const USAGE = {
  input_tokens: 10,
  cache_read_input_tokens: 1000,
  cache_creation_input_tokens: 300,
  cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 },
  output_tokens: 50,
  service_tier: "standard",
  speed: "standard",
};
/** USAGE at the claude-opus-5-5 list prices: 4 in, 5 and 8 written, 0.2 read, 20 out. */
const USAGE_USD = (10 * 4 + 1000 * 0.2 + 100 * 5 + 200 * 8 + 50 * 20) / 1e6;

function assistant(o: RecordOptions = {}): string {
  const id = o.id ?? "a";
  const usage: Record<string, unknown> = { ...USAGE, ...o.usage };
  if (!("iterations" in usage)) usage.iterations = [iteration("message", usage)];
  return JSON.stringify({
    type: "assistant",
    sessionId: o.session ?? S1,
    ...(o.agent ? { agentId: o.agent, isSidechain: true } : {}),
    requestId: `req_${id}`,
    timestamp: o.at ?? "2026-12-10T12:00:00.000Z",
    version: "2.1.353",
    cwd: `/home/${PRIVATE}`,
    message: {
      id: `msg_${id}`,
      role: "assistant",
      model: o.model ?? "claude-opus-5-5",
      content: [{ type: "text", text: `${PRIVATE} reply` }],
      usage,
    },
    ...o.extra,
  });
}

/** Writes `files` (path below the project folder -> lines) and returns the fake HOME. */
function seed(files: Record<string, string[]>): string {
  const home = makeTempDirSync("ak-usage-home-");
  const dir = path.join(home, ".claude", "projects", claudeProjectSlug(WORKSPACE));
  mkdirSync(dir, { recursive: true });
  for (const [name, lines] of Object.entries(files)) {
    const file = path.join(dir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, lines.map((l) => `${l}\n`).join(""));
  }
  return home;
}

const collect = (files: Record<string, string[]>, period = {}) =>
  collectUsage({ workspace: WORKSPACE, home: seed(files), ...period });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe("collectUsage", () => {
  it("counts a call once, however many records and files repeat it", async () => {
    const report = await collect({
      [`${S1}.jsonl`]: [assistant(), assistant(), assistant(), assistant({ id: "b" })],
      [`${S2}.jsonl`]: [assistant({ session: S2 }), assistant({ id: "c", session: S2 })],
    });
    expect(report.status).toBe("ok");
    expect(report.totals.all.calls).toBe(3);
    expect(report.repeatedRecords).toBe(3);
    expect(report.totals.all.cacheRead).toEqual({ value: 3000, unknownCalls: 0 });
    expect(report.totals.all.cacheWrite5m).toEqual({ value: 300, unknownCalls: 0 });
    expect(report.totals.all.cacheWrite1h).toEqual({ value: 600, unknownCalls: 0 });
    expect(report.totals.all.output.value).toBe(150);
    expect(report.totals.all.peakContext).toEqual({ value: 1310, unknownCalls: 0 });
    expect(report.totals.all.listPriceUsd.value).toBeCloseTo(3 * USAGE_USD, 10);
    expect(report.clientVersions).toEqual(["2.1.353"]);
  });

  it("separates main threads from workers and lists both", async () => {
    const report = await collect({
      [`${S1}.jsonl`]: [assistant()],
      [`${S1}/subagents/agent-w1.jsonl`]: [
        assistant({ id: "b", agent: "w1" }),
        assistant({ id: "c", agent: "w1", usage: { cache_read_input_tokens: 9000 } }),
      ],
      [`${S1}/subagents/nested/agent-w2.jsonl`]: [assistant({ id: "d", agent: "w2" })],
      // Not transcripts: never read.
      [`${S1}/subagents/agent-w1.meta.json`]: [assistant({ id: "e" })],
      [`${S1}/tool-results/x.jsonl`]: [assistant({ id: "f" })],
    });
    expect(report.totals.mainThreads.calls).toBe(1);
    expect(report.totals.workers.calls).toBe(3);
    expect(report.sessions).toMatchObject([{ sessionId: S1, workers: 2, calls: 4 }]);
    expect(report.workers.map((w) => [w.agentId, w.calls, w.peakContext.value])).toEqual([
      ["w1", 2, 9310],
      ["w2", 1, 1310],
    ]);
  });

  it("does not guess a cache split that is missing or does not add up", async () => {
    const report = await collect({
      [`${S1}.jsonl`]: [
        assistant(),
        assistant({ id: "b", usage: { cache_creation: undefined } }),
        assistant({ id: "c", usage: { cache_creation_input_tokens: 999 } }),
        assistant({
          id: "d",
          usage: { cache_creation: undefined, cache_creation_input_tokens: 0 },
        }),
      ],
    });
    const { all } = report.totals;
    expect(all.cacheWrite).toEqual({ value: 1599, unknownCalls: 0 });
    expect(all.cacheWrite5m).toEqual({ value: 100, unknownCalls: 2 });
    expect(all.cacheWrite1h).toEqual({ value: 200, unknownCalls: 2 });
    expect(all.listPriceUsd.unknownCalls).toBe(2);
  });

  it("counts and prices each request of a call on the model that ran it", async () => {
    const report = await collect({
      [`${S1}.jsonl`]: [assistant({ usage: advised() }), assistant({ usage: advised() })],
    });
    const { all } = report.totals;
    expect(report).toMatchObject({ multiRequestCalls: 1, unrecognisedCalls: 0 });
    expect(all.calls).toBe(1);
    expect(all.input).toEqual({ value: 5020, unknownCalls: 0 });
    expect(all.cacheRead).toEqual({ value: 2300, unknownCalls: 0 });
    expect(all.cacheWrite5m).toEqual({ value: 200, unknownCalls: 0 });
    expect(all.cacheWrite1h).toEqual({ value: 400, unknownCalls: 0 });
    expect(all.output).toEqual({ value: 800, unknownCalls: 0 });
    // The larger of the two executor prompts: neither their sum nor the advisor's 5000.
    expect(all.peakContext).toEqual({ value: 1610, unknownCalls: 0 });
    const advisorUsd = (5000 * 8 + 700 * 40) / 1e6;
    expect(all.listPriceUsd.value).toBeCloseTo(2 * USAGE_USD + (300 * 0.2) / 1e6 + advisorUsd, 10);
  });

  it("keeps the tokens but no price when the advisor's model or speed is not known", async () => {
    const report = await collect({
      [`${S1}.jsonl`]: [
        assistant({ usage: advised({ model: "claude-next-9" }) }),
        assistant({ id: "b", usage: advised({ model: undefined }) }),
        assistant({ id: "c", usage: { ...advised(), speed: "fast" } }),
      ],
    });
    expect(report.totals.all.output).toEqual({ value: 2400, unknownCalls: 0 });
    expect(report.totals.all.peakContext.value).toBe(1610);
    expect(report.totals.all.listPriceUsd).toEqual({ value: null, unknownCalls: 3 });
    expect(report.unpricedModels).toEqual([
      { model: "claude-next-9", calls: 1 },
      { model: "unknown", calls: 1 },
    ]);
  });

  it("leaves a figure unknown when one request does not report it", async () => {
    const report = await collect({
      [`${S1}.jsonl`]: [assistant({ usage: advised({ output_tokens: undefined }) })],
    });
    expect(report.totals.all.input.value).toBe(5020);
    expect(report.totals.all.output).toEqual({ value: null, unknownCalls: 1 });
    expect(report.totals.all.listPriceUsd).toEqual({ value: null, unknownCalls: 1 });
  });

  it("uses no breakdown of an unknown type or one that contradicts the call's counts", async () => {
    const report = await collect({
      [`${S1}.jsonl`]: [
        assistant({ usage: advised({}, "new_kind") }),
        assistant({ id: "b", usage: { ...advised(), output_tokens: 101 } }),
        assistant({ id: "c", usage: { iterations: "changed" } }),
        assistant({ id: "d", usage: { iterations: [7] } }),
      ],
    });
    const { all } = report.totals;
    expect(all.calls).toBe(4);
    expect(report.unrecognisedCalls).toBe(4);
    for (const m of [all.input, all.cacheRead, all.output, all.peakContext, all.listPriceUsd]) {
      expect(m).toEqual({ value: null, unknownCalls: 4 });
    }
    expect(renderUsage(report)).toContain("4 calls with a request breakdown");
  });

  it("reads a call without a breakdown as one request", async () => {
    const report = await collect({
      [`${S1}.jsonl`]: [
        assistant({ usage: { iterations: undefined } }),
        assistant({ id: "b", usage: { iterations: [] } }),
      ],
    });
    expect(report.totals.all.peakContext).toEqual({ value: 1310, unknownCalls: 0 });
    expect(report.totals.all.listPriceUsd.value).toBeCloseTo(2 * USAGE_USD, 10);
  });

  it("leaves unlisted models, tiers and speeds without a price", async () => {
    const report = await collect({
      [`${S1}.jsonl`]: [
        assistant({ model: "claude-next-9" }),
        assistant({ id: "b", usage: { service_tier: "priority" } }),
        assistant({ id: "c", usage: { speed: undefined } }),
        assistant({ id: "d", model: "claude-sonnet-5-5", usage: { speed: "fast" } }),
      ],
    });
    expect(report.totals.all.listPriceUsd).toEqual({ value: null, unknownCalls: 4 });
    expect(report.unpricedModels).toEqual([{ model: "claude-next-9", calls: 1 }]);
    expect(renderUsage(report)).toContain("1 call on claude-next-9: no list price");
  });

  it("treats a field on which repeated records disagree as unknown", async () => {
    const report = await collect({
      [`${S1}.jsonl`]: [assistant(), assistant({ usage: { output_tokens: 51 } })],
    });
    expect(report.totals.all.calls).toBe(1);
    expect(report.totals.all.output).toEqual({ value: null, unknownCalls: 1 });
    expect(report.totals.all.cacheRead.value).toBe(1000);
  });

  it("reports records it cannot identify instead of dropping them silently", async () => {
    const report = await collect({
      [`${S1}.jsonl`]: [
        assistant({ extra: { requestId: undefined } }),
        assistant({ id: "b", extra: { message: { id: "msg_b", tokens: 5 } } }),
        '{"type":"assistant", broken',
      ],
    });
    expect(report.totals.all.calls).toBe(0);
    expect(report.totals.all.unreadableRecords).toBe(3);
    const text = renderUsage(report);
    expect(text).toMatch(/all\s+unknown\s+unknown/);
    expect(text).toContain("3 records in an unknown format");
    expect(text).not.toContain("have no price");
  });

  it("skips records Claude Code made itself, other record types and a write in progress", async () => {
    const home = seed({
      [`${S1}.jsonl`]: [
        assistant(),
        assistant({ id: "b", model: "<synthetic>", extra: { requestId: undefined } }),
        JSON.stringify({ type: "user", message: { role: "user", content: '"assistant"' } }),
      ],
    });
    const file = path.join(home, ".claude/projects", claudeProjectSlug(WORKSPACE), `${S1}.jsonl`);
    writeFileSync(file, assistant({ id: "c" }).slice(0, 200), { flag: "a" });
    const report = await collectUsage({ workspace: WORKSPACE, home });
    expect(report.totals.all).toMatchObject({ calls: 1, unreadableRecords: 0 });
  });

  it("splits lines on newlines only (U+2028 is valid inside a JSON string)", async () => {
    const line = assistant().replace(`${PRIVATE} reply`, "one\u2028two\u2029three");
    const report = await collect({ [`${S1}.jsonl`]: [line] });
    expect(report.totals.all).toMatchObject({ calls: 1, unreadableRecords: 0 });
  });

  it("does not follow symlinks", async () => {
    const home = seed({ [`${S1}.jsonl`]: [assistant()] });
    const outside = path.join(makeTempDirSync("ak-usage-out-"), "agent-x.jsonl");
    writeFileSync(outside, `${assistant({ id: "z", agent: "x" })}\n`);
    const dir = path.join(home, ".claude/projects", claudeProjectSlug(WORKSPACE));
    symlinkSync(outside, path.join(dir, `${S2}.jsonl`));
    symlinkSync(path.dirname(outside), path.join(dir, "linked"));
    const report = await collectUsage({ workspace: WORKSPACE, home });
    expect(report.totals.all.calls).toBe(1);
  });

  it("filters by call time: since is inclusive, until is not", async () => {
    const files = {
      [`${S1}.jsonl`]: [
        assistant({ id: "a", at: "2026-12-01T00:00:00.000Z" }),
        assistant({ id: "b", at: "2026-12-02T00:00:00.000Z" }),
        assistant({ id: "c", at: "2026-12-03T00:00:00.000Z" }),
        assistant({ id: "d", extra: { timestamp: undefined } }),
      ],
    };
    const period = { since: Date.UTC(2026, 11, 2), until: Date.UTC(2026, 11, 3) };
    const report = await collect(files, period);
    // The undated call may or may not belong to the period: said, not counted.
    expect(report.totals.all).toMatchObject({ calls: 1, unreadableRecords: 1 });
    expect(report.from).toBe("2026-12-02T00:00:00.000Z");
    expect((await collect(files)).totals.all.calls).toBe(4);
  });

  it("says none without transcripts and unknown when no record is recognised", async () => {
    const none = await collect({});
    expect(none.status).toBe("none");
    expect(renderUsage(none)).toContain("No Claude Code transcripts for /work/demo");
    const changed = await collect({ [`${S1}.jsonl`]: ['{"kind":"reply","tokens":12}'] });
    expect(changed.status).toBe("unrecognised");
    expect(renderUsage(changed)).toMatch(/^Usage: unknown\./);
  });

  it("lets no text field out of the reader", async () => {
    const report = await collect({
      [`${S1}.jsonl`]: [
        JSON.stringify({ type: "custom-title", customTitle: `${PRIVATE} "assistant"` }),
        assistant({ extra: { slug: PRIVATE, gitBranch: PRIVATE } }),
      ],
      [`${S1}/subagents/agent-w1.jsonl`]: [assistant({ id: "b", agent: "w1" })],
    });
    expect(JSON.stringify(report)).not.toContain(PRIVATE);
    expect(renderUsage(report)).not.toContain(PRIVATE);
  });
});

describe("worker record: tokens per plan and to-do", () => {
  const W = ["w1", "w2", "w3", "w4"];
  const files = () => ({
    [`${S1}.jsonl`]: [assistant({ id: "main" })],
    ...Object.fromEntries(
      W.map((w, i) => [
        `${S1}/subagents/agent-${w}.jsonl`,
        [
          assistant({ id: w, agent: w, usage: { cache_read_input_tokens: 1000 * (i + 1) } }),
          assistant({ id: `${w}b`, agent: w, model: "claude-unlisted" }),
        ],
      ]),
    ),
  });
  /** Workspace whose record holds `lines` as they are, damaged ones included. */
  function workspace(lines: string[]): string {
    const root = makeTempDirSync("ak-usage-ws-");
    const file = path.join(root, WORKER_TODOS_RELPATH);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, lines.join("\n"));
    return root;
  }
  const line = (agent: string, plan: string, todo: string) =>
    JSON.stringify({ at: "2026-12-24T00:00:00.000Z", agent, plan, todo });
  async function report(lines: string[], period = {}) {
    const root = workspace(lines);
    const home = makeTempDirSync("ak-usage-home-");
    const dir = path.join(home, ".claude", "projects", claudeProjectSlug(root));
    for (const [name, content] of Object.entries(files())) {
      const file = path.join(dir, name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${content.join("\n")}\n`);
    }
    return collectUsage({ workspace: root, home, ...period });
  }
  const FIELDS = ["input", "cacheRead", "cacheWrite", "output", "listPriceUsd"] as const;

  it("adds two workers of one to-do, and every split adds up to the total", async () => {
    const r = await report([
      line("w1", "a.plan.md", "t1"),
      line("w2", "a.plan.md", "t1"),
      line("w3", "a.plan.md", "t2"),
    ]);
    const { plans, rows, unattributed } = r.todos;
    expect(r.todos.status).toBe("ok");
    expect(rows.map((t) => [t.plan, t.todoId, t.workers, t.calls])).toEqual([
      ["a.plan.md", "t1", 2, 4],
      ["a.plan.md", "t2", 1, 2],
    ]);
    expect(plans.map((p) => [p.plan, p.workers, p.calls])).toEqual([["a.plan.md", 3, 6]]);
    // Main thread (1) and w4 (2), which has no record.
    expect(unattributed.calls).toBe(3);
    for (const split of [plans, rows]) {
      const parts = [...split, unattributed];
      expect(parts.reduce((n, p) => n + p.calls, 0)).toBe(r.totals.all.calls);
      for (const f of FIELDS) {
        expect(parts.reduce((n, p) => n + (p[f].value ?? 0), 0)).toBeCloseTo(
          r.totals.all[f].value ?? 0,
          10,
        );
        expect(parts.reduce((n, p) => n + p[f].unknownCalls, 0)).toBe(r.totals.all[f].unknownCalls);
      }
    }
    const text = renderUsage(r);
    expect(text).toMatch(/a\.plan\.md\s+3\s+6 /);
    expect(text).toMatch(/ {2}t1\s+2\s+4 /);
    expect(text).toMatch(/unattributed\s+3 /);
    expect(text).toMatch(/all\s+9 /);
  });

  it("reports recorded workers without calls and damaged lines, and guesses neither", async () => {
    const r = await report([
      line("w1", "a.plan.md", "t1"),
      '{"at":"2026-12-24T00:00',
      "null",
      JSON.stringify({ agent: "w2", plan: "a.plan.md" }),
      line("gone", "a.plan.md", "t9"),
    ]);
    expect(r.todos).toMatchObject({ recordedWithoutCalls: 1, unreadableRecordLines: 3 });
    expect(r.todos.rows.map((t) => t.todoId)).toEqual(["t1"]);
    expect(renderUsage(r)).toContain("1 recorded worker without a call in this report");
    expect(renderUsage(r)).toContain("3 lines of");
  });

  it("the last record of a worker wins; without a match to-dos stay unknown", async () => {
    const fixed = await report([line("w1", "a.plan.md", "t1"), line("w1", "b.plan.md", "t2")]);
    expect(fixed.todos.rows.map((t) => `${t.plan} ${t.todoId}`)).toEqual(["b.plan.md t2"]);
    const none = await report([line("gone", "a.plan.md", "t1")]);
    expect(none.todos.status).toBe("unknown");
    expect(none.todos.unattributed.calls).toBe(none.totals.all.calls);
  });
});

describe("listPrices", () => {
  const request = { serviceTier: "standard", speed: "standard", promptTokens: 1 };

  it("applies the cache multipliers of the price page to fast mode", () => {
    expect(listPrices({ ...request, model: "claude-opus-5-5", speed: "fast" })).toEqual({
      input: 8,
      write5m: 10,
      write1h: 16,
      read: 0.4,
      output: 40,
    });
  });

  it("prices Claude Haiku 5.5 by prompt length, per request", () => {
    const at = (promptTokens: number) =>
      listPrices({ ...request, model: "claude-haiku-5-5", promptTokens })?.input;
    expect([at(100_000), at(100_001)]).toEqual([0.1, 0.5]);
  });
});

describe("agent-kit usage", () => {
  async function run(args: Record<string, unknown>): Promise<string> {
    let out = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    });
    // biome-ignore lint/suspicious/noExplicitAny: citty run context is not needed beyond args
    await (usageCommand.run as any)({ args: { json: false, cwd: WORKSPACE, ...args } });
    return out;
  }

  it("prints a labelled list-price equivalent, the price date and unattributed to-dos", async () => {
    vi.stubEnv("HOME", seed({ [`${S1}.jsonl`]: [assistant()] }));
    const text = await run({});
    expect(text).toMatch(/all\s+1\s+10\s+1,000\s+100\s+200\s+50\s+1,310\s+US\$ 0\.00/);
    expect(text).toMatch(/List-price equivalent: token list prices of \d{4}-\d{2}-\d{2} \(https:/);
    expect(text).toContain("It is not a bill.");
    expect(text).toContain("Claude Code 2.1.353");
    expect(text).toContain("To-dos: unknown. 1 call unattributed");
    expect(text).not.toContain("+?");
  });

  it("--json prints every row; --limit cuts the text tables", async () => {
    const files = Object.fromEntries(
      [S1, S2].map((s) => [`${s}.jsonl`, [assistant({ id: s, session: s })]]),
    );
    vi.stubEnv("HOME", seed(files));
    const json = JSON.parse(await run({ json: true, limit: "1" }));
    expect(json).toMatchObject({ version: 1, harness: "claude-code", status: "ok" });
    expect(json.sessions).toHaveLength(2);
    expect(json.todos).toMatchObject({ status: "unknown", rows: [], unattributed: { calls: 2 } });
    expect(await run({ limit: "1" })).toContain("(1 of 2; --limit 0 or --json for all)");
  });

  it("rejects a date or limit it cannot read", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const args of [{ since: "yesterday" }, { until: "2026-13-40" }, { limit: "-1" }]) {
      process.exitCode = undefined;
      expect(await run(args)).toBe("");
      expect(process.exitCode).toBe(1);
    }
    expect(error).toHaveBeenCalledTimes(3);
  });

  it("is listed in the grouped help", () => {
    expect(CLI_HELP_GROUPS.find((g) => g.id === "dashboard")?.commands).toContain("usage");
  });
});
