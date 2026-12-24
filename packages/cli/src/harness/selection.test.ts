import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeTempDir } from "../test-support/temp-dir.js";
import { claudeHarness } from "./claude.js";
import {
  reportRecordedHarnesses,
  type SelectHarnessesInput,
  selectHarnesses,
} from "./selection.js";
import type { Harness, HarnessId, HarnessRefusal } from "./types.js";

interface Fake {
  found?: boolean;
  files?: boolean;
  refusal?: HarnessRefusal;
  /** The other tool that reads the files is detected. */
  reader?: boolean;
}

/** Test-only registry entry. A flag must decide without a look at the machine. */
function fake(id: string, state: Fake, looked: string[] = []): Harness {
  return {
    ...claudeHarness,
    id: id as HarnessId,
    displayName: id.toUpperCase(),
    owns: [`.${id}/`],
    detect: async () => {
      looked.push(id);
      return state.found ? { source: `\`${id}\` is on PATH` } : null;
    },
    refusal: async () => state.refusal,
    hasFiles: async () => Boolean(state.files),
    readers: [
      {
        displayName: `${id} reader`,
        detect: async () => {
          looked.push(`${id} reader`);
          return state.reader ? "here" : null;
        },
      },
    ],
  };
}

async function select(
  states: Record<"one" | "two", Fake>,
  input: Partial<SelectHarnessesInput> = {},
) {
  const looked: string[] = [];
  const result = await selectHarnesses("/r", {
    command: "install",
    flags: {},
    harnesses: [fake("one", states.one, looked), fake("two", states.two, looked)],
    ...input,
  });
  return {
    selected: result.decisions.filter((d) => d.selected).map((d) => d.harness.id as string),
    drift: result.decisions.filter((d) => d.reportDrift).map((d) => d.harness.id as string),
    record: result.record,
    lines: result.notices.map((n) => n.text),
    warned: result.notices.some((n) => n.warn),
    looked,
  };
}

const BOTH = { one: { found: true }, two: { found: true } };
const NONE = { one: {}, two: {} };

describe("selectHarnesses: flags and detection", () => {
  it.each([
    ["no flag: every detected one", BOTH, {}, ["one", "two"]],
    ["no flag, one detected", { one: {}, two: { found: true } }, {}, ["two"]],
    ["a positive flag: only the named one", BOTH, { one: true }, ["one"]],
    ["a positive flag for one that is not detected", { ...BOTH, one: {} }, { one: true }, ["one"]],
    ["both positive flags", NONE, { one: true, two: true }, ["one", "two"]],
    ["a negative flag: the detected ones without it", BOTH, { one: false }, ["two"]],
    ["both negative flags", BOTH, { one: false, two: false }, []],
    ["positive with negative: the positive ones", BOTH, { one: true, two: false }, ["one"]],
    ["nothing detected", NONE, {}, []],
  ])("%s", async (_name, states, flags, expected) => {
    for (const command of ["install", "update"] as const) {
      const { selected, record } = await select(states, { command, flags });
      expect(selected).toEqual(expected);
      expect(record).toEqual(expected);
    }
  });

  it("does not look at the machine when a positive flag decides", async () => {
    expect((await select(BOTH, { flags: { one: true } })).looked).toEqual([]);
    expect((await select(BOTH, { flags: { one: false } })).looked).toEqual(["two"]);
  });

  it("names the signal and the flag that leaves the harness out", async () => {
    expect((await select({ one: { found: true }, two: {} })).lines).toEqual([
      "ONE detected (`one` is on PATH): including its slash commands and hooks. Use --no-one to leave them out.",
    ]);
  });

  it("names the flags that are still open in one line when nothing is detected", async () => {
    expect((await select(NONE)).lines).toEqual([
      "No supported coding agent detected: only the kit core is installed. Add one with --one or --two.",
    ]);
    expect((await select(NONE, { flags: { one: false } })).lines).toEqual([
      "No supported coding agent detected: only the kit core is installed. Add one with --two.",
    ]);
    expect((await select(NONE, { flags: { one: false, two: false } })).lines).toEqual([]);
    expect((await select(NONE, { command: "update", recorded: [] })).lines).toEqual([]);
  });
});

describe("selectHarnesses: the recorded list", () => {
  const update = (states: Record<"one" | "two", Fake>, input: Partial<SelectHarnessesInput>) =>
    select(states, { command: "update", ...input });

  it("update keeps to the list, whatever is detected", async () => {
    const { selected, record, drift, lines } = await update(BOTH, { recorded: ["one"] });
    expect({ selected, record, drift }).toEqual({ selected: ["one"], record: ["one"], drift: [] });
    expect(lines).toEqual([
      "ONE is listed in .cursor/agent-kit.json: including its slash commands and hooks. Use --no-one to leave them out.",
      // --two alone would set the list to two only.
      "TWO detected (`two` is on PATH), but it is not in the harness list: nothing was written. Use --one --two to add TWO.",
    ]);
    expect((await update(NONE, { recorded: ["one"] })).selected).toEqual(["one"]);
  });

  it("an empty list stays core only", async () => {
    const { selected, record, lines } = await update(BOTH, { recorded: [] });
    expect(selected).toEqual([]);
    expect(record).toEqual([]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("Use --one to add ONE.");
  });

  it("a positive flag sets the list, and a harness that drops out keeps its files", async () => {
    const { selected, record, drift, lines } = await update(BOTH, {
      recorded: ["one"],
      flags: { two: true },
    });
    expect({ selected, record, drift }).toEqual({ selected: ["two"], record: ["two"], drift: [] });
    expect(lines).toEqual([
      "ONE is out of the harness list: its files stay as they are and `update` no longer refreshes them (.one/).",
    ]);
  });

  it("a negative flag takes the id out, once, and still reports drift", async () => {
    const flags = { one: false };
    const first = await update(NONE, { recorded: ["one", "two"], flags });
    expect(first).toMatchObject({ selected: ["two"], record: ["two"], drift: ["one"] });
    expect(first.lines.filter((line) => line.startsWith("ONE is out"))).toHaveLength(1);
    const again = await update(NONE, { recorded: first.record, flags });
    expect(again.lines.filter((line) => line.startsWith("ONE is out"))).toHaveLength(0);
  });

  it("without the field: the files of the kit plus detection, on both commands", async () => {
    const states = { one: { files: true }, two: { found: true } };
    for (const command of ["install", "update"] as const) {
      expect(await select(states, { command })).toMatchObject({
        selected: ["one", "two"],
        record: ["one", "two"],
      });
    }
    const dropped = await update({ one: { files: true }, two: {} }, { flags: { one: false } });
    expect(dropped.record).toEqual([]);
    expect(dropped.lines[0]).toMatch(/^ONE is out of the harness list/);
  });

  it("install adds what it detects to the list", async () => {
    const states = { one: {}, two: { found: true } };
    expect((await select(states, { recorded: ["one"] })).record).toEqual(["one", "two"]);
    expect((await select(states, { recorded: [] })).record).toEqual(["two"]);
  });

  it("keeps ids it does not know, with one line", async () => {
    const recorded = ["later", "one", "newer"];
    const plain = await update(NONE, { recorded });
    expect(plain.selected).toEqual(["one"]);
    expect(plain.record).toEqual(["one", "later", "newer"]);
    expect(plain.lines.filter((line) => line.includes("does not know: later, newer"))).toHaveLength(
      1,
    );
    expect((await update(NONE, { recorded, flags: { two: true } })).record).toEqual([
      "two",
      "later",
      "newer",
    ]);
  });
});

describe("selectHarnesses: refusals", () => {
  const problem = { reason: "a symlink.", warn: true };
  const choice = { reason: "protected.", warn: false };

  it("writes nothing and says why; a problem stays in the list, a choice does not", async () => {
    const symlink = await select({ one: { found: true, refusal: problem }, two: {} });
    expect(symlink).toMatchObject({ selected: [], drift: ["one"], record: ["one"], warned: true });
    expect(symlink.lines).toEqual(["ONE detected (`one` is on PATH), but a symlink."]);
    const mine = await select({ one: { found: true, refusal: choice }, two: {} });
    expect(mine).toMatchObject({ selected: [], record: [], warned: false });
  });

  it("applies to a recorded harness, and never to a flag", async () => {
    const states = { one: { refusal: choice }, two: {} };
    const input = { command: "update", recorded: ["one"] } as const;
    expect(await select(states, input)).toMatchObject({ selected: [], record: ["one"] });
    expect((await select(states, { ...input, flags: { one: true } })).selected).toEqual(["one"]);
  });
});

describe("selectHarnesses: a tool that reads the files of a harness", () => {
  const states = { one: { reader: true }, two: {} };

  it("install writes the files for it; the harness itself or a flag comes first", async () => {
    const { selected, record, lines } = await select(states);
    expect({ selected, record }).toEqual({ selected: ["one"], record: ["one"] });
    expect(lines).toEqual([
      "one reader detected (here): including the ONE files, which one reader reads. Use --no-one to leave them out.",
    ]);
    expect((await select({ ...states, one: { reader: true, found: true } })).lines[0]).toMatch(
      /^ONE detected/,
    );
    expect((await select(states, { flags: { one: false } })).selected).toEqual([]);
    expect((await select(states, { flags: { two: true } })).selected).toEqual(["two"]);
  });

  it("update only names the flag, with or without the field", async () => {
    for (const recorded of [undefined, []]) {
      const { selected, record, lines } = await select(states, { command: "update", recorded });
      expect({ selected, record }).toEqual({ selected: [], record: [] });
      expect(lines).toEqual([
        "one reader detected (here), but it reads the ONE files, which are not in the harness list: nothing was written. Use --one to add ONE.",
      ]);
    }
  });

  it.skipIf(process.platform === "win32")("Grok Build is the reader of Claude Code", async () => {
    const root = await makeTempDir("ak-select-grok-");
    const bin = await makeTempDir("ak-select-grok-bin-");
    await writeFile(path.join(bin, "grok"), "#!/bin/sh\n");
    const run = async () =>
      selectHarnesses(root, {
        command: "install",
        flags: {},
        detect: { env: { PATH: bin }, platform: "linux" },
      });
    expect((await run()).record).toEqual([]); // not executable
    await chmod(path.join(bin, "grok"), 0o755);
    const { decisions, notices, record } = await run();
    expect(record).toEqual(["claude"]);
    expect(decisions[0]).toMatchObject({ selected: true, reader: "Grok Build" });
    expect(notices).toEqual([
      {
        text: "Grok Build detected (`grok` is on PATH): including the Claude Code files, which Grok Build reads in a folder it trusts (`grok --trust`). Use --no-claude to leave them out.",
      },
    ]);
    await mkdir(path.join(root, ".claude"));
    await writeFile(path.join(root, ".claude/settings.local.json"), "{}\n");
    expect((await run()).notices[0]?.text).toMatch(/^Claude Code detected/);
  });
});

describe("reportRecordedHarnesses", () => {
  const report = (recorded: string[] | undefined, one: Fake, two: Fake = {}) =>
    reportRecordedHarnesses("/r", recorded, [fake("one", one), fake("two", two)]);

  it("names the list in one line", async () => {
    expect(await report(["one"], { files: true })).toEqual({
      recorded: ["one"],
      summary: "ONE",
      advisories: [],
    });
    expect((await report([], {})).summary).toBe("none (kit core only)");
    expect(await report(undefined, { files: true })).toMatchObject({
      recorded: null,
      advisories: [],
    });
  });

  it("advises on a listed harness without files, files without a listing, and unknown ids", async () => {
    const { summary, advisories } = await report(["one", "later"], {}, { files: true });
    expect(summary).toBe("ONE, later");
    expect(advisories).toHaveLength(3);
    expect(advisories[0]).toContain("ONE is listed in .cursor/agent-kit.json, but its files");
    expect(advisories[0]).toContain("update --no-one");
    expect(advisories[1]).toContain("Files of the kit for TWO are here");
    expect(advisories[1]).toContain("update --one --two");
    expect(advisories[2]).toContain("does not know: later");
  });
});
