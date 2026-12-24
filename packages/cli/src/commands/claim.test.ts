import { describe, expect, it } from "vitest";
import type { ClaimEntry, ClaimRecord } from "../plan-loop/path-claims.js";
import { CLI_HELP_GROUPS } from "../welcome/help-groups.js";
import { claimListRows, formatClaimConflict, renderClaimList, resolveClaimOwner } from "./claim.js";

const holder: ClaimRecord = {
  version: 1,
  path: "packages/cli/src/commands",
  pid: 4242,
  start: null,
  sessionId: "sess-x",
  uuid: "u",
  claimedAt: Date.parse("2026-12-19T10:00:00Z"),
  updatedAt: Date.parse("2026-12-19T10:00:00Z"),
};

describe("resolveClaimOwner", () => {
  it("takes --pid and --session over the environment", () => {
    const owner = resolveClaimOwner({
      pid: "777",
      session: "s-flag",
      env: { CLAUDE_PID: "1", CLAUDE_CODE_SESSION_ID: "s-env" },
    });
    expect(owner).toMatchObject({ pid: 777, sessionId: "s-flag" });
  });

  it("falls back to AGENT_KIT_CLAIM_PID, then CLAUDE_PID; session from Claude Code, then the queue lease", () => {
    expect(
      resolveClaimOwner({ env: { AGENT_KIT_CLAIM_PID: "55", CLAUDE_PID: "66" } }),
    ).toMatchObject({ pid: 55, sessionId: null });
    expect(
      resolveClaimOwner({
        env: { CLAUDE_PID: "66", AGENT_KIT_QUEUE_LEASE_SESSION: "lease-1" },
      }),
    ).toMatchObject({ pid: 66, sessionId: "lease-1" });
    expect(
      resolveClaimOwner({
        env: {
          CLAUDE_PID: "66",
          CLAUDE_CODE_SESSION_ID: "cc-1",
          AGENT_KIT_QUEUE_LEASE_SESSION: "lease-1",
        },
      }),
    ).toMatchObject({ sessionId: "cc-1" });
  });

  it("reads the new names first", () => {
    const env = {
      MISSIONKIT_CLAIM_PID: "44",
      AGENT_KIT_CLAIM_PID: "55",
      MISSIONKIT_QUEUE_LEASE_SESSION: "lease-new",
      AGENT_KIT_QUEUE_LEASE_SESSION: "lease-old",
    };
    expect(resolveClaimOwner({ env })).toMatchObject({ pid: 44, sessionId: "lease-new" });
  });

  it("refuses to guess an owner pid and rejects invalid ones", () => {
    expect(() => resolveClaimOwner({ env: {} })).toThrow(/No owner pid/);
    expect(() => resolveClaimOwner({ pid: "abc", env: {} })).toThrow(/not a valid pid/);
    expect(() => resolveClaimOwner({ pid: "1", env: {} })).toThrow(/not a valid pid/);
  });
});

describe("claim output", () => {
  const now = holder.updatedAt + 30_000;

  it("names the holder on a conflict", () => {
    expect(formatClaimConflict({ path: "packages/cli/src/commands/queue.ts", holder }, now)).toBe(
      "Claim held: packages/cli/src/commands/queue.ts (overlaps packages/cli/src/commands) by pid 4242, session sess-x, updated 30s ago.",
    );
    expect(formatClaimConflict({ path: holder.path, holder }, now)).toBe(
      "Claim held: packages/cli/src/commands by pid 4242, session sess-x, updated 30s ago.",
    );
  });

  it("lists live and stale claims", () => {
    const entries: ClaimEntry[] = [
      { lockDir: "/x/a.lock", record: holder, state: { kind: "live" } },
      {
        lockDir: "/x/b.lock",
        record: { ...holder, path: "docs", pid: 9 },
        state: { kind: "stale", reason: "owner pid 9 is gone" },
      },
    ];
    expect(renderClaimList(entries, now)).toBe(
      [
        "Path claims (2):",
        "  packages/cli/src/commands  pid 4242, session sess-x, updated 30s ago",
        "  docs  pid 9, session sess-x, updated 30s ago  [stale: owner pid 9 is gone]",
        "",
      ].join("\n"),
    );
    expect(claimListRows(entries)[1]).toEqual({
      path: "docs",
      pid: 9,
      sessionId: "sess-x",
      claimedAt: "2026-12-19T10:00:00.000Z",
      updatedAt: "2026-12-19T10:00:00.000Z",
      state: "stale",
      reason: "owner pid 9 is gone",
    });
    expect(renderClaimList([])).toBe("No path claims (.cursor/context/claims).\n");
  });

  it("is listed under MISSION in root help", () => {
    expect(CLI_HELP_GROUPS.find((g) => g.id === "mission")?.commands).toContain("claim");
  });
});
