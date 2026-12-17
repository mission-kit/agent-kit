import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  classifyDispatchEnd,
  detectUsageLimit,
  dispatchStopLabel,
  dispatchStopReason,
  formatDispatchStop,
} from "./usage-limit.js";

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const line = (event: unknown) => JSON.stringify(event);

describe("detectUsageLimit", () => {
  it("a rejected rate_limit_event is a limit; allowed and allowed_warning are not", () => {
    const hit = detectUsageLimit(
      line({
        type: "rate_limit_event",
        rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: 1791500000 },
      }),
    );
    expect(hit).toEqual({
      source: "rate_limit_event",
      detail: `five_hour rejected resets ${new Date(1791500000 * 1000).toISOString()}`,
    });
    for (const status of ["allowed", "allowed_warning"]) {
      expect(
        detectUsageLimit(line({ type: "rate_limit_event", rate_limit_info: { status } })),
      ).toBe(null);
    }
  });

  it("an error result naming a limit is a limit; a success result quoting one is not", () => {
    expect(
      detectUsageLimit(
        line({
          type: "result",
          is_error: true,
          result: "Claude AI usage limit reached|1791500000",
        }),
      ),
    ).toEqual({ source: "result", detail: "Claude AI usage limit reached|1791500000" });
    expect(
      detectUsageLimit(
        line({ type: "result", is_error: true, errors: ["429 Too Many Requests from upstream"] }),
      )?.source,
    ).toBe("result");
    expect(
      detectUsageLimit(line({ type: "result", is_error: false, result: "watch the rate limit" })),
    ).toBe(null);
    expect(
      detectUsageLimit(line({ type: "result", is_error: true, result: "Not logged in" })),
    ).toBe(null);
  });

  it("assistant text never counts; a vendor stderr line with a limit phrase does", () => {
    expect(
      detectUsageLimit(
        line({
          type: "assistant",
          message: { content: [{ type: "text", text: "We hit a usage limit last week." }] },
        }),
      ),
    ).toBe(null);
    expect(detectUsageLimit("Error: You've hit your usage limit. Try again later.")).toEqual({
      source: "stderr",
      detail: "Error: You've hit your usage limit. Try again later.",
    });
    expect(detectUsageLimit("Too many MCP tools for this model")).toBe(null);
  });

  it("the recorded claude fixture (allowed rate limits only) has no limit", async () => {
    const log = await readFile(
      path.join(FIXTURES, "claude-stream-run-plan-all-queue-drift.log"),
      "utf8",
    );
    expect(detectUsageLimit(log)).toBe(null);
  });
});

describe("classifyDispatchEnd (one-shot dispatch, ADR 2026-10-08 amend 2026-12-08)", () => {
  const limitLog =
    "ActionRequiredError: You've hit your usage limit Get Cursor Pro for more Agent usage, unlimited Tab, and more.\n";

  it("names a usage limit on a non-zero exit, or on exit 0 when the session ended on an error result", () => {
    for (const end of [{ exitCode: 1 }, { exitCode: 0, lastResultIsError: true }]) {
      const stop = classifyDispatchEnd({
        backendId: "cursor-agent",
        ...end,
        hitlStopped: false,
        logText: limitLog,
      });
      expect(stop).toEqual({
        kind: "usage-limit",
        limit: expect.objectContaining({ source: "stderr" }),
      });
      if (!stop) throw new Error("expected a stop");
      expect(dispatchStopLabel(stop)).toBe("usage limit");
      expect(formatDispatchStop("cursor-agent", stop, "log.txt")).toBe(
        "cursor-agent stopped on a usage limit (ActionRequiredError: You've hit your usage limit Get Cursor Pro for more Agent usage, unlimited Tab, and more.) - stopping. The plan is unchanged: run again after the reset, or with --backend <other>. See log: log.txt",
      );
    }
  });

  it("a non-zero exit with no limit is a generic exit stop; exit 0 is silent", () => {
    const stop = classifyDispatchEnd({
      backendId: "claude",
      exitCode: 3,
      hitlStopped: false,
      logText:
        '{"type":"assistant","message":{"content":[{"type":"text","text":"usage limit"}]}}\n',
    });
    expect(stop).toEqual({ kind: "exit", exitCode: 3 });
    if (!stop) throw new Error("expected a stop");
    expect(dispatchStopLabel(stop)).toBe("exit 3");
    expect(formatDispatchStop("claude", stop, "l.log")).toBe(
      "claude exited with code 3; see log: l.log",
    );
    expect(
      classifyDispatchEnd({ backendId: "claude", exitCode: 0, hitlStopped: false, logText: "" }),
    ).toBeNull();
  });

  it("exit 0 after a clean last result (or none) is silent even with a limit signal earlier in the log", () => {
    const midLog = [
      JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected" } }),
      "429 Too Many Requests",
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done" }),
    ].join("\n");
    for (const lastResultIsError of [false, undefined]) {
      expect(
        classifyDispatchEnd({
          backendId: "claude",
          exitCode: 0,
          hitlStopped: false,
          ...(lastResultIsError === undefined ? {} : { lastResultIsError }),
          logText: midLog,
        }),
      ).toBeNull();
    }
  });

  it("a HITL or operator stop keeps its own record (null)", () => {
    expect(
      classifyDispatchEnd({
        backendId: "claude",
        exitCode: 1,
        hitlStopped: true,
        logText: limitLog,
      }),
    ).toBeNull();
  });

  it("the local backend is never scanned for a limit (ADR 2026-11-28 point 2)", () => {
    expect(
      classifyDispatchEnd({
        backendId: "local",
        exitCode: 1,
        hitlStopped: false,
        logText: limitLog,
      }),
    ).toEqual({ kind: "exit", exitCode: 1 });
    expect(
      classifyDispatchEnd({
        backendId: "local",
        exitCode: 0,
        hitlStopped: false,
        logText: limitLog,
      }),
    ).toBeNull();
  });
});

describe("backend-unavailable stop (local model gone mid-run)", () => {
  it("names the model, the recovery and no engine switch; reason and label follow", () => {
    const stop = { kind: "backend-unavailable" as const, detail: "omarchy:q is stopped" };
    const line = formatDispatchStop("local", stop, "log.txt");
    expect(line).toBe(
      "local model unavailable (omarchy:q is stopped) - stopping. The plan is unchanged: start the model again (`agent-kit models` shows its state), then run again; the run never moves to another engine. See log: log.txt",
    );
    expect(dispatchStopLabel(stop)).toBe("model unavailable");
    expect(dispatchStopReason("local", stop)).toBe("backend-unavailable: local");
    expect(dispatchStopReason("claude", { kind: "exit", exitCode: 2 })).toBeNull();
    expect(dispatchStopReason("claude", null)).toBeNull();
  });
});
