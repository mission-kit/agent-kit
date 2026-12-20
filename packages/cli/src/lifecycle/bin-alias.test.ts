import { describe, expect, it, vi } from "vitest";
import {
  AGENT_KIT_ALIAS_DEPRECATION,
  isAgentKitAliasInvocation,
  maybePrintAliasDeprecation,
} from "./bin-alias.js";

describe("agent-kit bin alias deprecation (Mission Kit rename r2, decision 2)", () => {
  it("recognizes the alias by the invoked binary name", () => {
    expect(isAgentKitAliasInvocation("/home/op/.nvm/versions/node/v22.12.0/bin/agent-kit")).toBe(
      true,
    );
    expect(isAgentKitAliasInvocation("/home/op/.local/bin/missionkit")).toBe(false);
    expect(isAgentKitAliasInvocation("/repo/packages/cli/dist/index.js")).toBe(false);
    expect(isAgentKitAliasInvocation(undefined)).toBe(false);
  });

  it("prints the notice only through the alias", () => {
    const write = vi.fn();
    expect(maybePrintAliasDeprecation("/usr/bin/agent-kit", write)).toBe(true);
    expect(write).toHaveBeenCalledWith(`${AGENT_KIT_ALIAS_DEPRECATION}\n`);

    const silent = vi.fn();
    expect(maybePrintAliasDeprecation("/usr/bin/missionkit", silent)).toBe(false);
    expect(silent).not.toHaveBeenCalled();
  });

  it("names the Agent Kit CLI, the new command and the removal version (decision 8 shape)", () => {
    expect(AGENT_KIT_ALIAS_DEPRECATION).toContain("Agent Kit CLI");
    expect(AGENT_KIT_ALIAS_DEPRECATION).not.toContain("Mission Kit CLI");
    expect(AGENT_KIT_ALIAS_DEPRECATION).not.toContain("@missionkit/agent-kit");
    expect(AGENT_KIT_ALIAS_DEPRECATION).toContain("npx missionkit");
    expect(AGENT_KIT_ALIAS_DEPRECATION).toContain("7.0");
  });

  it("never throws when stderr is closed", () => {
    expect(
      maybePrintAliasDeprecation("/usr/bin/agent-kit", () => {
        throw new Error("EBADF");
      }),
    ).toBe(true);
  });
});
