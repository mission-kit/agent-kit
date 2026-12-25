import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseHandoffMarkdown } from "../../../../dashboard/lib/semantic-model.mjs";
import { makeTempDir } from "../test-support/temp-dir.js";
import { describeOverLongLines, type HandoffPruneIo, pruneHandoffFile } from "./handoff-growth.js";

const LONG = "x".repeat(2_100);
const entry = (n: number) => `- **Tick ${n} (completed):** body ${n}.`;
const FIELDS = [
  "- **Plan:** `a.plan.md`",
  "- **Mode:** run-plan-all",
  "- **Gaps:** none",
  "- **Backlog plans:**",
  `  - \`a.plan.md\` (added; 1/3) ${LONG}`,
  "  - `b.plan.md`",
  "- **Parked plans:** none",
  "- **Run queue:** [a.plan.md, b.plan.md]",
  "- **Queue cursor:** 0 (current: a.plan.md)",
  "- **Queue status:** running",
  `- **Ship runbook:** {"plans": [], "pad": "${LONG}"}`,
  "- **Queue outcomes:**",
  "    b.plan.md: deferred-operator (gate: Ask b-accept (`Accept` / `Modify`))",
];
const HANDOFF = [
  "# Handoff - synth",
  "",
  ...[8, 7, 6, 5, 4, 3, 2, 1].map(entry),
  ...FIELDS,
  "",
].join("\n");

async function workspace(handoff = HANDOFF) {
  const root = await makeTempDir("agent-kit-handoff-growth-");
  execFileSync("git", ["init", "-q"], { cwd: root });
  await writeFile(path.join(root, ".gitignore"), ".cursor/HANDOFF.md\n");
  await mkdir(path.join(root, ".cursor", "context"), { recursive: true });
  const file = path.join(root, ".cursor", "HANDOFF.md");
  await writeFile(file, handoff);
  return {
    root,
    file,
    read: () => readFile(file, "utf8"),
    archives: async () => {
      const dir = path.join(root, ".cursor", "context", "archive");
      const names = await readdir(dir).catch(() => []);
      return Promise.all(names.sort().map((n) => readFile(path.join(dir, n), "utf8")));
    },
  };
}

/** Every line of `before` is in HANDOFF or in an archive. */
function expectNoTextLost(before: string, after: string, archives: string[]) {
  const have = new Set([after, ...archives].join("\n").split("\n"));
  expect(before.split("\n").filter((l) => !have.has(l))).toEqual([]);
}

describe("pruneHandoffFile", () => {
  it("moves the older closed entries whole, then has nothing left to do", async () => {
    const ws = await workspace();
    const first = await pruneHandoffFile(ws.root, { keep: 5 });
    const after = await ws.read();
    const archives = await ws.archives();
    expect(first).toMatchObject({
      status: "pruned",
      archiveRel: expect.stringMatching(/^\.cursor\/context\/archive\/handoff-.+\.md$/),
    });
    expect(archives).toHaveLength(1);
    expect(archives[0]).toContain([3, 2, 1].map(entry).join("\n\n"));
    expect(after).toContain(FIELDS.join("\n"));
    expect(describeOverLongLines(after)).toContain("Backlog plans");
    expectNoTextLost(HANDOFF, after, archives);
    // Mission Control reads the same model.
    expect(parseHandoffMarkdown(after)).toEqual(parseHandoffMarkdown(HANDOFF));

    expect((await pruneHandoffFile(ws.root, { keep: 5 })).status).toBe("nothing");
    expect(await ws.read()).toBe(after);
    // HANDOFF is ignored here, so its archive does not show in git either.
    const status = execFileSync("git", ["status", "--short", "-uall"], { cwd: ws.root });
    expect(status.toString()).toBe("?? .gitignore\n");
  });
});

describe("pruneHandoffFile failures leave HANDOFF as it was", () => {
  const fail = async (io: (file: string) => Partial<HandoffPruneIo>) => {
    const ws = await workspace();
    const outcome = await pruneHandoffFile(ws.root, { keep: 5, io: io(ws.file) });
    expect(outcome.status).toBe("failed");
    expect(await ws.archives()).toEqual([]);
    expect((await readdir(path.dirname(ws.file))).sort()).toEqual(["HANDOFF.md", "context"]);
    return ws;
  };

  it("archive cannot be written", async () => {
    const ws = await fail(() => ({ createFile: () => Promise.reject(new Error("ENOSPC")) }));
    expect(await ws.read()).toBe(HANDOFF);
  });

  it("archive reads back different", async () => {
    const ws = await fail(() => ({
      readFile: async (file) => {
        const text = await readFile(file, "utf8");
        return file.includes("archive") ? text.slice(1) : text;
      },
    }));
    expect(await ws.read()).toBe(HANDOFF);
  });

  it("HANDOFF changed after it was read", async () => {
    const ws = await fail((handoff) => ({
      readFile: async (file) => {
        // Another writer lands while the archive is being checked.
        if (file.includes("archive")) await writeFile(handoff, `${HANDOFF}- **New:** entry\n`);
        return readFile(file, "utf8");
      },
    }));
    expect(await ws.read()).toBe(`${HANDOFF}- **New:** entry\n`);
  });
});
