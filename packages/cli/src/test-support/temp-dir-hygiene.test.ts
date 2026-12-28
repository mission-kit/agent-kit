import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { makeTempDirSync } from "./temp-dir.js";
import { formatTempLeak, leftoverTempEntries } from "./vitest-global-setup.js";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SELF = fileURLToPath(import.meta.url);

/** Test sources the rule covers: `*.test.ts` and `*.test-helpers.ts` under src/. */
function testSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...testSources(full));
    else if (/\.test(-helpers)?\.ts$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** Text of the argument list of the call whose `(` is at `open`. */
function callArgs(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

/**
 * `mkdtemp`/`mkdtempSync` calls that create a dir directly under the system
 * temp dir (`tmpdir()` or a `/tmp` literal), as `line: call` entries.
 * A `mkdtemp` under a root the test already manages is fine.
 */
function rawTmpdirMkdtemps(text: string): string[] {
  const hits: string[] = [];
  for (const m of text.matchAll(/\bmkdtemp(?:Sync)?\s*\(/g)) {
    const open = (m.index ?? 0) + m[0].length - 1;
    const args = callArgs(text, open);
    if (/\btmpdir\s*\(\s*\)|["'`]\/tmp\b/.test(args)) {
      const line = text.slice(0, m.index).split("\n").length;
      hits.push(`${line}: ${m[0]}${args.replace(/\s+/g, " ").trim()})`);
    }
  }
  return hits;
}

describe("temp-dir hygiene rule", () => {
  it("test sources create system temp dirs only through makeTempDir/makeTempDirSync", () => {
    const violations: string[] = [];
    for (const file of testSources(SRC)) {
      if (file === SELF) continue;
      for (const hit of rawTmpdirMkdtemps(readFileSync(file, "utf8"))) {
        violations.push(`${path.relative(SRC, file)}:${hit}`);
      }
    }
    expect(
      violations,
      "use makeTempDir/makeTempDirSync from src/test-support/temp-dir.ts; they remove the dir at file end",
    ).toEqual([]);
  });

  it("flags mkdtemp under tmpdir() or /tmp and lets a managed root through", () => {
    const sample = [
      'const a = await mkdtemp(path.join(tmpdir(), "ak-a-"));',
      "const b = mkdtempSync(",
      "  join(os.tmpdir(), `ak-b-`),",
      ");",
      'const c = mkdtempSync("/tmp/ak-c-");',
      'const d = mkdtempSync(join(TEST_ROOT, "ak-d-"));',
      'const e = await makeTempDir("ak-e-");',
    ].join("\n");
    expect(rawTmpdirMkdtemps(sample)).toEqual([
      '1: mkdtemp(path.join(tmpdir(), "ak-a-"))',
      "2: mkdtempSync(join(os.tmpdir(), `ak-b-`),)",
      '5: mkdtempSync("/tmp/ak-c-")',
    ]);
  });
});

describe("temp-dir hygiene guard (vitest globalSetup)", () => {
  it("runs this suite inside a private agent-kit-vitest- temp root", async () => {
    const { tmpdir } = await import("node:os");
    expect(path.basename(tmpdir())).toMatch(/^agent-kit-vitest-\d+-\w{6}$/);
  });

  it("reports every leftover entry and ignores tool caches", () => {
    const root = makeTempDirSync("ak-hygiene-root-");
    mkdirSync(path.join(root, "ak-root-abc123"));
    writeFileSync(path.join(root, "agent-kit-driver-x.log"), "");
    mkdirSync(path.join(root, "tsx-1000"));
    mkdirSync(path.join(root, "tsx-cache-1000"));
    const left = leftoverTempEntries(root);
    expect(left).toEqual(["agent-kit-driver-x.log", "ak-root-abc123"]);
    const message = formatTempLeak(root, left);
    expect(message).toContain(`left 2 entries in its private temp root ${root}:`);
    expect(message).toContain("  ak-root-abc123");
    expect(message).toContain("makeTempDir/makeTempDirSync");
  });

  it("caps a long leftover list", () => {
    const names = Array.from({ length: 53 }, (_, i) => `ak-${i}`);
    const message = formatTempLeak("/r", names);
    expect(message).toContain("left 53 entries");
    expect(message).toContain("... and 3 more");
    expect(formatTempLeak("/r", ["ak-x"])).toContain("left 1 entry in");
  });
});
