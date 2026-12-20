import { describe, expect, it } from "vitest";
import { nodeFloorMessage, warnIfNodeBelowFloor } from "./node-floor.js";

describe("node floor notice", () => {
  it("is silent at and above 22.12", () => {
    expect(nodeFloorMessage("v22.12.0")).toBeNull();
    expect(nodeFloorMessage("v26.1.0")).toBeNull();
  });

  it("names the version, the floor and the way forward below 22.12", () => {
    const message = nodeFloorMessage("v20.18.1") ?? "";
    expect(message).toContain("Node.js 22.12 or newer");
    expect(message).toContain("this is v20.18.1");
    expect(message).toContain("mise use -g node@22");
    expect(message).toContain("nvm install 22");
    expect(message.split("\n")).toHaveLength(2);
    expect(nodeFloorMessage("v22.11.0")).not.toBeNull();
  });

  it("prints once to an interactive stderr and never to a pipe", () => {
    const out: string[] = [];
    expect(
      warnIfNodeBelowFloor({
        nodeVersion: "v18.20.5",
        stderrIsTTY: true,
        write: (t) => out.push(t),
      }),
    ).toBe(true);
    expect(out).toHaveLength(1);
    expect(
      warnIfNodeBelowFloor({
        nodeVersion: "v18.20.5",
        stderrIsTTY: false,
        write: (t) => out.push(t),
      }),
    ).toBe(false);
    expect(
      warnIfNodeBelowFloor({
        nodeVersion: "v22.12.0",
        stderrIsTTY: true,
        write: (t) => out.push(t),
      }),
    ).toBe(false);
    expect(out).toHaveLength(1);
  });
});
