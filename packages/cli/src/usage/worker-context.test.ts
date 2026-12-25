import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runGuardShellHook } from "../commands/guard.js";
import { makeTempDirSync } from "../test-support/temp-dir.js";
import { WORKER_CALL_CAP, WORKER_CONTEXT_CAP, workerContextCap } from "./worker-context.js";

const PRIVATE = "PRIVATE-TEXT";

/** One API call: `records` lines that repeat the same usage, as Claude Code writes them. */
function call(agent: string, id: string, context: number, records = 1): string[] {
  const line = JSON.stringify({
    type: "assistant",
    sessionId: "s",
    agentId: agent,
    requestId: `req_${id}`,
    timestamp: "2026-12-24T06:00:00.000Z",
    message: {
      id: `msg_${id}`,
      model: "claude-opus-5-6",
      content: [{ type: "text", text: PRIVATE }],
      usage: {
        input_tokens: 2,
        cache_read_input_tokens: context - 102,
        cache_creation_input_tokens: 100,
        output_tokens: 5,
      },
    },
  });
  return Array(records).fill(line);
}

function seed(workers: Record<string, string[]>): string {
  const session = path.join(makeTempDirSync("ak-worker-context-"), "s.jsonl");
  const dir = path.join(session.slice(0, -".jsonl".length), "subagents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(session, `${call("", "main", 900_000).join("\n")}\n`);
  for (const [id, lines] of Object.entries(workers)) {
    writeFileSync(path.join(dir, `agent-${id}.jsonl`), lines.map((l) => `${l}\n`).join(""));
  }
  return session;
}

async function ask(
  payload: Record<string, unknown>,
  command = "agent-kit queue worker-context",
  format = "claude",
): Promise<string> {
  return runGuardShellHook(format, {
    readStdin: async () => ({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command },
      cwd: "/tmp",
      ...payload,
    }),
  });
}

const answer = (out: string) => JSON.parse(out).hookSpecificOutput;

describe("queue worker-context through the PreToolUse(Bash) hook", () => {
  it("answers each of two running workers with its own context, not the newest file", async () => {
    const transcript_path = seed({
      w1: [...call("w1", "a", 40_000, 3), ...call("w1", "b", 60_000, 2)],
      w2: [...call("w2", "c", 170_000)],
    });
    const w1 = answer(await ask({ agent_id: "w1", transcript_path }));
    expect(w1.additionalContext).toContain("60,000 tokens at the last recorded call, cap 150,000");
    expect(w1.additionalContext).toContain("Go on.");
    const w2 = answer(await ask({ agent_id: "w2", transcript_path }));
    expect(w2.additionalContext).toContain("170,000 tokens");
    expect(w2.additionalContext).toContain("Checkpoint:");
    expect(w2.additionalContext).toContain("return outcome partial");
  });

  it("only annotates: no permission decision, also at the cap", async () => {
    const transcript_path = seed({ w1: call("w1", "a", WORKER_CONTEXT_CAP) });
    const out = answer(await ask({ agent_id: "w1", transcript_path }));
    expect(Object.keys(out).sort()).toEqual(["additionalContext", "hookEventName"]);
    expect(out.additionalContext).toContain("Checkpoint:");
  });

  it("uses half of the window the host reports when that is lower", async () => {
    expect([200_000, 1_000_000, undefined, "x"].map(workerContextCap)).toEqual([
      100_000, 150_000, 150_000, 150_000,
    ]);
    const transcript_path = seed({ w1: call("w1", "a", 110_000) });
    const context_window = { context_window_size: 200_000 };
    const out = answer(await ask({ agent_id: "w1", transcript_path, context_window }));
    expect(out.additionalContext).toContain("cap 100,000. Checkpoint:");
  });

  it("says unknown, with the call limit, when it cannot read the worker's own file", async () => {
    const transcript_path = seed({
      empty: [],
      damaged: [...call("damaged", "a", 1000), '{"type":"assistant","message":'],
      mixed: call("someone-else", "a", 50_000),
      changed: ['{"type":"assistant","agentId":"changed","message":{"id":"x"}}'],
    });
    for (const agent_id of ["missing", "empty", "mixed", "changed", "../../s"]) {
      const out = answer(await ask({ agent_id, transcript_path }));
      expect(out.additionalContext, agent_id).toBe(
        `Worker context: unknown. Stop taking new work after ${WORKER_CALL_CAP} model calls.`,
      );
    }
    expect(answer(await ask({ agent_id: "w1" })).additionalContext).toContain("unknown");
  });

  it("skips a last line that is still being written", async () => {
    const transcript_path = seed({ w1: call("w1", "a", 1000) });
    const file = path.join(transcript_path.slice(0, -6), "subagents", "agent-w1.jsonl");
    writeFileSync(file, `${call("w1", "a", 1000)[0]}\n{"type":"assistant","mess`);
    const out = answer(await ask({ agent_id: "w1", transcript_path }));
    expect(out.additionalContext).toContain("1,000 tokens");
  });

  it("stays silent outside a worker, for other commands and for other harnesses", async () => {
    const transcript_path = seed({ w1: call("w1", "a", 400_000) });
    expect(await ask({ transcript_path })).toBe("");
    expect(await ask({ agent_id: "w1", transcript_path }, "ls")).toBe("");
    expect(await ask({ agent_id: "w1", transcript_path }, undefined, "qwen")).toBe("");
  });

  it("a denied command stays denied when it also asks", async () => {
    const transcript_path = seed({ w1: call("w1", "a", 1000) });
    const out = answer(
      await ask(
        { agent_id: "w1", transcript_path },
        "git push --force origin main; agent-kit queue worker-context",
      ),
    );
    expect(out.permissionDecision).toBe("deny");
  });

  it("puts no message text in the answer", async () => {
    const transcript_path = seed({ w1: call("w1", "a", 1000) });
    expect(await ask({ agent_id: "w1", transcript_path })).not.toContain(PRIVATE);
  });
});
