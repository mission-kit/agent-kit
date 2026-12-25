/**
 * The routines that use the plan owner record (ADR 2026-12-19_cross-machine-plan-owner-record,
 * amendments of 2026-12-24): each one releases, and none of them can reach the remote of a
 * project that has no `planOwner` block.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { KIT_PATHS } from "../utils/kit-paths.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const COMMANDS = path.join(ROOT, KIT_PATHS.kit.commands);
const read = (name: string) => readFileSync(path.join(COMMANDS, name), "utf8");
/** Every `agent-kit owner ...` call written in a command, up to the closing backtick. */
const calls = (text: string) => text.match(/agent-kit owner (?:set|release|status)[^`]*/g) ?? [];

describe("plan owner in the routines", () => {
  it.each(["run-plan-all.md", "continue-plan.md"])("%s sets and releases", (name) => {
    const found = calls(read(name));
    expect(found.some((c) => c.startsWith("agent-kit owner set <plan> --todo <to-do>"))).toBe(true);
    expect(found.some((c) => c.startsWith("agent-kit owner release <plan>"))).toBe(true);
  });

  it("handoff.md releases", () => {
    expect(calls(read("handoff.md"))).toEqual(["agent-kit owner release <plan> --if-enabled"]);
  });

  it("every call in every command carries --if-enabled", () => {
    for (const name of readdirSync(COMMANDS).filter((f) => f.endsWith(".md"))) {
      for (const call of calls(read(name))) expect(call, name).toContain("--if-enabled");
    }
  });

  it("an owner that cannot be read never counts as free", () => {
    expect(read("run-plan-all.md")).toContain("`skipped-owner-unreadable`, never free");
    expect(read("continue-plan.md")).toContain("exit 3 (cannot tell, never free): stop");
  });
});
