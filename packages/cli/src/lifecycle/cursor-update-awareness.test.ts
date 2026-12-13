import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { CURSOR_AWARENESS_SPAWN_TIMEOUT_MS } from "../hooks/session-start.js";
import {
  bundledInventoryDirs,
  CHANGELOG_FETCH_TIMEOUT_MS,
  CURSOR_UPDATE_FEED,
  checkCursorUpdateAwareness,
  compareCursorVersion,
  DEFAULT_CURSOR_CHANGELOG_URL,
  extractChangelogFeatureKeywords,
  extractLatestCursorVersion,
  extractReleaseNotesFeatureKeywords,
  findMissingInventoryKeywords,
  grokBuildReleaseNotesUrl,
  isPlausibleCursorVersion,
  parseInventoryRefreshed,
  parseOpenActionIds,
  readCursorUpdateCheckPrefs,
  resolveInventoryRoot,
  stampCursorUpdateCheck,
} from "./cursor-update-awareness.js";

const fixtureDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixtureHtml = readFileSync(path.join(fixtureDir, "cursor-changelog-excerpt.html"), "utf8");
const featureKeywordHtml = readFileSync(
  path.join(fixtureDir, "cursor-changelog-feature-keyword.html"),
  "utf8",
);
/** Recorded https://x.ai/cli/changelogs/2.0.13.external.md (2026-12-06): sections 2.0.13 .. 2.0.10. */
const releaseNotes = readFileSync(
  path.join(fixtureDir, "grok-build-release-notes-2.0.13.md"),
  "utf8",
);

/** Synthetic release notes naming a feature the inventory omits. */
const WIDGET_NOTES = `# 2.0.14 — 2026-12-06

## Features

- **WidgetForge** builds widgets; try \`/goal\` to set one.
- **Plans** now sync.

## Bug Fixes

- **\`/compact\`** keeps its row.

# 2.0.13 — 2026-12-04

## Features

- **Tables** paste as tables.
`;

function writeConfig(cwd: string, cursorUpdateCheck: Record<string, unknown>): void {
  mkdirSync(path.join(cwd, ".cursor", "context"), { recursive: true });
  writeFileSync(
    path.join(cwd, ".cursor", "context", "config.json"),
    JSON.stringify({ cursorUpdateCheck }),
    "utf8",
  );
}

function readCheckPrefs(cwd: string): Record<string, unknown> {
  return (
    JSON.parse(readFileSync(path.join(cwd, ".cursor", "context", "config.json"), "utf8")) as {
      cursorUpdateCheck: Record<string, unknown>;
    }
  ).cursorUpdateCheck;
}

/** A CLI package dir without the inventory copy (broken or partial install). */
function emptyBundle(): string[] {
  return [mkdtempSync(path.join(tmpdir(), "cursor-awareness-nobundle-"))];
}

/** A fake CLI package copy of the inventory, laid out like packages/cli/cursor-audit/. */
function fakeBundle(inventoryBody: string): string {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), "cursor-awareness-pkg-")), "cursor-audit");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "cursor-native-audit.md"), inventoryBody, "utf8");
  writeFileSync(
    path.join(dir, "cursor-3-features.md"),
    "| Feature | What it does | How Agent Kit uses it |\n|---------|-----------|----------------------|\n| Plans | Native Cursor plans | Agent Kit generates plans |\n",
    "utf8",
  );
  return dir;
}

function writeInventory(cwd: string, body: string): void {
  mkdirSync(path.join(cwd, "docs"), { recursive: true });
  writeFileSync(path.join(cwd, "docs", "cursor-native-audit.md"), body, "utf8");
  writeFileSync(
    path.join(cwd, "docs", "cursor-3-features.md"),
    `| Feature | What it does | How Agent Kit uses it |
|---------|-----------|----------------------|
| Plans | Native Cursor plans | Agent Kit generates plans |
`,
    "utf8",
  );
}

describe("cursor-update-awareness helpers", () => {
  it("defaults cursorUpdateCheck to opt-in false", () => {
    expect(readCursorUpdateCheckPrefs({})).toMatchObject({
      enabled: false,
      intervalDays: 7,
      lastSeenCursorVersion: null,
    });
  });

  it("reads the Grok Build version feed: the whole body is one X.Y.Z version", () => {
    expect(DEFAULT_CURSOR_CHANGELOG_URL).toBe("https://x.ai/cli/unified/latest");
    expect(extractLatestCursorVersion("2.0.13\n")).toBe("2.0.13");
    expect(extractLatestCursorVersion("  v2.0.13  ")).toBe("2.0.13");
    expect(grokBuildReleaseNotesUrl("2.0.13")).toBe(
      "https://x.ai/cli/changelogs/2.0.13.external.md",
    );
  });

  it("never guesses a version from anything else (no any-token fallback)", () => {
    // cursor.com/changelog markup: the old fallback read 20.103 / 49.511 noise.
    expect(fixtureHtml).toContain("49.511");
    expect(extractLatestCursorVersion(fixtureHtml)).toBeNull();
    expect(extractLatestCursorVersion('<path d="M0 20.103 33.51-76.69"/>')).toBeNull();
    // grok.com RSS: "Grok 4.7" names the model, not the product.
    expect(
      extractLatestCursorVersion(
        "<item><title>Grok Build 2.0.9</title><description>Now on Grok 4.7</description></item>",
      ),
    ).toBeNull();
    expect(extractLatestCursorVersion("3.0 Apr 2 · Changelog\n3.6 May 29")).toBeNull();
    expect(extractLatestCursorVersion("20.103")).toBeNull();
    expect(extractLatestCursorVersion("")).toBeNull();
    expect(isPlausibleCursorVersion("49.511")).toBe(false);
    expect(isPlausibleCursorVersion("2.0.13")).toBe(true);
  });

  it("names features from the newest release notes section only when there is no baseline", () => {
    expect(extractReleaseNotesFeatureKeywords(releaseNotes, null)).toEqual([
      { version: "2.0.13", keyword: "Tables" },
    ]);
  });

  it("names features from every section newer than the baseline, skipping bug fixes and headings", () => {
    const named = extractReleaseNotesFeatureKeywords(releaseNotes, "2.0.9");
    expect(named.map((n) => n.version)).toEqual(["2.0.13", "2.0.11", "2.0.10"]);
    expect(named.map((n) => n.keyword)).toEqual([
      "Tables",
      "Plugin install failures",
      ".cursor/rules/*.mdc files",
    ]);
    const words = named.map((n) => n.keyword).join(" ");
    expect(words).not.toMatch(/2\.0\.1\d/);
    expect(words).not.toMatch(/Features|Bug Fixes/);
    // `/model` and `/compact` appear only under Bug Fixes.
    expect(words).not.toContain("/model");
    expect(words).not.toContain("/compact");
    expect(extractReleaseNotesFeatureKeywords(releaseNotes, "2.0.13")).toEqual([]);
  });

  it("extracts named changelog features and ignores CSS noise", () => {
    expect(featureKeywordHtml).toContain("49.511");
    const keywords = extractChangelogFeatureKeywords(featureKeywordHtml);
    expect(keywords).toContain("WidgetForge");
    expect(keywords).toContain("/goal");
    expect(keywords.join(" ")).not.toMatch(/49\.511/);
    expect(
      findMissingInventoryKeywords(keywords, "| Feature | What |\n| Plans | Native |"),
    ).toEqual(expect.arrayContaining(["WidgetForge", "/goal"]));
  });

  it("keeps spawn timeout above changelog fetch timeout", () => {
    expect(CURSOR_AWARENESS_SPAWN_TIMEOUT_MS).toBeGreaterThan(CHANGELOG_FETCH_TIMEOUT_MS);
  });

  it("compares loose Cursor versions", () => {
    expect(compareCursorVersion("2.0.13", "2.0.9")).toBe(1);
    expect(compareCursorVersion("3.6", "3.5")).toBe(1);
    expect(compareCursorVersion("3.6", "3.6.0")).toBe(0);
    expect(compareCursorVersion("3.5", "3.6")).toBe(-1);
  });

  it("parses inventory refresh date and open actions", () => {
    const md =
      "Living audit; last refreshed **2026-07-19**.\n\n| ID | Status | Action |\n|----|--------|--------|\n| A4 | Open | Align hooks |\n| A5 | Open | Add AGENTS.md |\n| A1 | ✅ Done | Fix |\n";
    expect(parseInventoryRefreshed(md)).toBe("2026-07-19");
    expect(parseOpenActionIds(md)).toEqual(["A4", "A5"]);
  });
});

describe("checkCursorUpdateAwareness", () => {
  it("reports open inventory actions as advisory gaps (offline)", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "cursor-awareness-"));
    writeInventory(
      cwd,
      "Living audit; last refreshed **2026-07-19**.\n\n| ID | Status | Action |\n|----|--------|--------|\n| A4 | Open | Align hooks |\n",
    );

    const result = await checkCursorUpdateAwareness(cwd, { offline: true });
    expect(result.applyRecommended).toBe(false);
    expect(result.fieldReportRecommended).toBe(false);
    expect(result.status).toBe("gaps-found");
    expect(result.openActionIds).toEqual(["A4"]);
    expect(result.gaps.some((g) => g.id === "open-action-A4")).toBe(true);
    expect(result.conveyorHint).toContain("/backlog-add");
  });

  it("detects a Grok Build release ahead of a Grok Build baseline", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "cursor-awareness-"));
    writeInventory(
      cwd,
      "Living audit; last refreshed **2026-07-19**.\n\n| ID | Status | Action |\n|----|--------|--------|\n| A1 | ✅ Done | Fix |\n",
    );
    writeConfig(cwd, { enabled: true, lastSeenCursorVersion: "2.0.9", feed: CURSOR_UPDATE_FEED });

    const result = await checkCursorUpdateAwareness(cwd, { changelogBody: "2.0.13\n" });
    expect(result.status).toBe("gaps-found");
    expect(result.latestCursorVersion).toBe("2.0.13");
    expect(result.lastSeenCursorVersion).toBe("2.0.9");
    expect(result.gaps.find((g) => g.id === "changelog-ahead")?.evidence).toContain(
      "Grok Build latest 2.0.13",
    );
  });

  it("discards a stored Cursor 3.x baseline instead of comparing it with 2.0.x, then baselines anew", async () => {
    for (const legacy of ["3.11", "20.103"]) {
      const cwd = mkdtempSync(path.join(tmpdir(), "cursor-awareness-legacy-"));
      writeInventory(
        cwd,
        "Living audit; last refreshed **2026-07-19**.\n\n| ID | Status | Action |\n|----|--------|--------|\n| A1 | ✅ Done | Fix |\n",
      );
      writeConfig(cwd, {
        enabled: true,
        lastSeenCursorVersion: legacy,
        changelogUrl: "https://cursor.com/changelog",
      });

      const result = await checkCursorUpdateAwareness(cwd, {
        stamp: true,
        changelogBody: "2.0.13",
      });
      expect(result.lastSeenCursorVersion).toBeNull();
      expect(result.changelogUrl).toBe(DEFAULT_CURSOR_CHANGELOG_URL);
      expect(result.gaps.some((g) => g.id === "changelog-ahead")).toBe(false);
      expect(result.gaps.some((g) => g.id === "changelog-baseline")).toBe(true);
      expect(result.gaps.find((g) => g.id === "changelog-baseline-reset")?.evidence).toContain(
        legacy,
      );

      const saved = readCheckPrefs(cwd);
      expect(saved.lastSeenCursorVersion).toBe("2.0.13");
      expect(saved.feed).toBe(CURSOR_UPDATE_FEED);
      expect(saved.changelogUrl).toBe(DEFAULT_CURSOR_CHANGELOG_URL);
      expect(saved).not.toHaveProperty("discardedBaseline");
    }
  });

  it("an offline --stamp never writes a Cursor baseline back", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "cursor-awareness-legacy-offline-"));
    writeInventory(cwd, "Living audit; last refreshed **2026-07-19**.\n");
    writeConfig(cwd, { enabled: true, lastSeenCursorVersion: "3.11" });
    await checkCursorUpdateAwareness(cwd, { stamp: true, offline: true });
    const saved = readCheckPrefs(cwd);
    expect(saved.lastSeenCursorVersion).toBeNull();
    expect(saved.feed).toBe(CURSOR_UPDATE_FEED);

    // A stamp with no version (the sessionStart path) drops it too.
    writeConfig(cwd, { enabled: true, lastSeenCursorVersion: "3.11" });
    await stampCursorUpdateCheck(cwd, {});
    expect(readCheckPrefs(cwd).lastSeenCursorVersion).toBeNull();
  });

  it("ignores a stored cursor.com changelogUrl and keeps another HTTPS override", () => {
    expect(
      readCursorUpdateCheckPrefs({
        cursorUpdateCheck: { changelogUrl: "https://cursor.com/changelog" },
      }).changelogUrl,
    ).toBe(DEFAULT_CURSOR_CHANGELOG_URL);
    expect(
      readCursorUpdateCheckPrefs({
        cursorUpdateCheck: { changelogUrl: "https://mirror.example/grok/latest" },
      }).changelogUrl,
    ).toBe("https://mirror.example/grok/latest");
  });

  it("reads the version feed, then that version's release notes, through one fetcher", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "cursor-awareness-fetch-"));
    const recentDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    writeInventory(
      cwd,
      `Living audit; last refreshed **${recentDate}**.\n\n| ID | Status | Action |\n|----|--------|--------|\n| A1 | ✅ Done | Fix |\n`,
    );
    writeConfig(cwd, { lastSeenCursorVersion: "2.0.13", feed: CURSOR_UPDATE_FEED });
    const urls: string[] = [];
    const result = await checkCursorUpdateAwareness(cwd, {
      fetchText: async (url) => {
        urls.push(url);
        return url === DEFAULT_CURSOR_CHANGELOG_URL ? "2.0.14\n" : WIDGET_NOTES;
      },
    });
    expect(urls).toEqual([
      "https://x.ai/cli/unified/latest",
      "https://x.ai/cli/changelogs/2.0.14.external.md",
    ]);
    expect(result.releaseNotesUrl).toBe("https://x.ai/cli/changelogs/2.0.14.external.md");
    expect(result.gaps.map((g) => g.id)).toEqual([
      "changelog-ahead",
      "feature-keyword-miss:widgetforge",
      "feature-keyword-miss:goal",
    ]);
  });

  it("a release notes failure is info, not an error", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "cursor-awareness-notes-404-"));
    writeInventory(cwd, "Living audit; last refreshed **2026-07-19**.\n");
    const result = await checkCursorUpdateAwareness(cwd, {
      fetchText: async (url) => {
        if (url === DEFAULT_CURSOR_CHANGELOG_URL) return "2.0.13";
        throw new Error("fetch failed: HTTP 404");
      },
    });
    expect(result.status).toBe("gaps-found");
    expect(result.latestCursorVersion).toBe("2.0.13");
    expect(result.gaps.find((g) => g.id === "release-notes-unavailable")?.severity).toBe("info");
  });

  it("does not read release notes when the version did not move", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "cursor-awareness-same-"));
    writeInventory(cwd, "Living audit; last refreshed **2026-07-19**.\n");
    writeConfig(cwd, { lastSeenCursorVersion: "2.0.13", feed: CURSOR_UPDATE_FEED });
    const urls: string[] = [];
    const result = await checkCursorUpdateAwareness(cwd, {
      fetchText: async (url) => {
        urls.push(url);
        return "2.0.13";
      },
    });
    expect(urls).toEqual([DEFAULT_CURSOR_CHANGELOG_URL]);
    expect(result.releaseNotesUrl).toBeNull();
    expect(result.gaps.some((g) => g.id.startsWith("changelog-"))).toBe(false);
  });

  it("a body without a version is an error: nothing compared, nothing stamped", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "cursor-awareness-"));
    writeInventory(
      cwd,
      "Living audit; last refreshed **2026-07-19**.\n\n| ID | Status | Action |\n|----|--------|--------|\n| A1 | ✅ Done | Fix |\n",
    );
    writeConfig(cwd, { enabled: true, lastSeenCursorVersion: "2.0.9", feed: CURSOR_UPDATE_FEED });

    const result = await checkCursorUpdateAwareness(cwd, {
      stamp: true,
      // Only CSS noise: no version; the stamp must not run at all.
      changelogBody: '<svg path d="0-49.511 33.51-76.69"></svg>',
    });
    expect(result.status).toBe("error");
    expect(result.message).toContain("no X.Y.Z version");
    const saved = readCheckPrefs(cwd);
    expect(saved.lastSeenCursorVersion).toBe("2.0.9");
    expect(saved.lastCheckedAt).toBeUndefined();
  });

  it("stampCursorUpdateCheck withholds lastSeen on implausible non-null version (T2)", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "cursor-awareness-"));
    writeConfig(cwd, { enabled: true, lastSeenCursorVersion: "2.0.9", feed: CURSOR_UPDATE_FEED });

    // Reach the stamp guard directly with a non-null implausible token (extractor bypass).
    await stampCursorUpdateCheck(cwd, { lastSeenCursorVersion: "49.511" });
    const cfg = JSON.parse(
      readFileSync(path.join(cwd, ".cursor", "context", "config.json"), "utf8"),
    ) as {
      cursorUpdateCheck: {
        lastSeenCursorVersion: string | null;
        lastCheckedAt: string | null;
      };
    };
    expect(cfg.cursorUpdateCheck.lastSeenCursorVersion).toBe("2.0.9");
    expect(cfg.cursorUpdateCheck.lastCheckedAt).toBeTruthy();
  });

  it("skips when respectPrefs and disabled", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "cursor-awareness-"));
    writeInventory(cwd, "last refreshed **2026-07-19**\n");
    const result = await checkCursorUpdateAwareness(cwd, { respectPrefs: true, offline: true });
    expect(result.status).toBe("skipped-disabled");
    expect(result.inventoryRoot).toBe(path.resolve(cwd));
  });

  it("skips when respectPrefs and within interval", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "cursor-awareness-"));
    writeInventory(cwd, "last refreshed **2026-07-19**\n");
    mkdirSync(path.join(cwd, ".cursor", "context"), { recursive: true });
    writeFileSync(
      path.join(cwd, ".cursor", "context", "config.json"),
      JSON.stringify({
        cursorUpdateCheck: {
          enabled: true,
          intervalDays: 7,
          lastCheckedAt: new Date().toISOString(),
        },
      }),
      "utf8",
    );
    const result = await checkCursorUpdateAwareness(cwd, { respectPrefs: true, offline: true });
    expect(result.status).toBe("skipped-interval");
    expect(result.inventoryRoot).toBe(path.resolve(cwd));
  });

  it("walks up from nested cwd to find inventory", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "cursor-awareness-walk-"));
    const recentDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    writeInventory(
      root,
      `Living audit; last refreshed **${recentDate}**.\n\n| ID | Status | Action |\n|----|--------|--------|\n| A1 | ✅ Done | Fix |\n`,
    );
    mkdirSync(path.join(root, ".git"), { recursive: true });
    const nested = path.join(root, "packages", "cli");
    mkdirSync(nested, { recursive: true });

    expect(await resolveInventoryRoot(nested)).toBe(path.resolve(root));
    const result = await checkCursorUpdateAwareness(nested, { offline: true });
    expect(result.status).toBe("current");
    expect(result.message).not.toMatch(/Missing inventory/);
    expect(result.inventoryRoot).toBe(path.resolve(root));
    expect(result.inventoryRoot).not.toBe(nested);
    expect(result.inventoryPath).toBe(path.join("docs", "cursor-native-audit.md"));
    expect(result.featuresPath).toBe(path.join("docs", "cursor-3-features.md"));
  });

  it("stamps prefs at resolved inventory root, not nested cwd", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "cursor-awareness-stamp-root-"));
    writeInventory(
      root,
      "Living audit; last refreshed **2026-07-19**.\n\n| ID | Status | Action |\n|----|--------|--------|\n| A1 | ✅ Done | Fix |\n",
    );
    mkdirSync(path.join(root, ".git"), { recursive: true });
    mkdirSync(path.join(root, ".cursor", "context"), { recursive: true });
    writeFileSync(
      path.join(root, ".cursor", "context", "config.json"),
      JSON.stringify({
        cursorUpdateCheck: {
          enabled: true,
          lastSeenCursorVersion: "2.0.9",
          feed: CURSOR_UPDATE_FEED,
        },
      }),
      "utf8",
    );
    const nested = path.join(root, "packages", "cli");
    mkdirSync(nested, { recursive: true });

    const result = await checkCursorUpdateAwareness(nested, {
      stamp: true,
      changelogBody: "2.0.13",
    });
    expect(result.inventoryRoot).toBe(path.resolve(root));
    expect(result.gaps.some((g) => g.id === "changelog-ahead")).toBe(true);

    const cfg = JSON.parse(
      readFileSync(path.join(root, ".cursor", "context", "config.json"), "utf8"),
    ) as { cursorUpdateCheck: { lastSeenCursorVersion: string | null } };
    expect(cfg.cursorUpdateCheck.lastSeenCursorVersion).toBe("2.0.13");
    expect(existsSync(path.join(nested, ".cursor"))).toBe(false);
  });

  it("does not inherit a parent kit inventory across a nested .git boundary", async () => {
    const kitroot = mkdtempSync(path.join(tmpdir(), "cursor-awareness-nested-kit-"));
    writeInventory(
      kitroot,
      "Living audit; last refreshed **2026-07-19**.\n\n| ID | Status | Action |\n|----|--------|--------|\n| Z9 | Open | Foreign kit action that the consumer does not own |\n",
    );
    mkdirSync(path.join(kitroot, ".git"), { recursive: true });
    const nestedCwd = path.join(kitroot, "consumer-app", "src");
    mkdirSync(nestedCwd, { recursive: true });
    mkdirSync(path.join(kitroot, "consumer-app", ".git"), { recursive: true });

    expect(await resolveInventoryRoot(nestedCwd)).toBeNull();
    const result = await checkCursorUpdateAwareness(nestedCwd, {
      offline: true,
      bundledInventoryDirs: emptyBundle(),
    });
    expect(result.status).toBe("error");
    expect(result.inventoryRoot).toBeNull();
    expect(result.openActionIds).toEqual([]);
    expect(result.gaps.some((g) => g.id === "open-action-Z9")).toBe(false);
    expect(result.message).toMatch(/Missing inventory/);
    expect(result.message).toMatch(/--cwd/);
  });

  it("errors with a reinstall hint when neither the checkout nor the CLI package has the inventory", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "cursor-awareness-nodocs-"));
    expect(await resolveInventoryRoot(cwd)).toBeNull();
    const result = await checkCursorUpdateAwareness(cwd, {
      offline: true,
      bundledInventoryDirs: emptyBundle(),
    });
    expect(result.status).toBe("error");
    expect(result.inventoryRoot).toBeNull();
    expect(result.inventorySource).toBeNull();
    expect(result.message).toMatch(/Missing inventory/);
    expect(result.message).toMatch(/Reinstall or update @dadado\/agent-kit-cli/);
    expect(result.message).toMatch(/--cwd/);
  });

  it("does not stamp under caller cwd when no inventory resolves at all", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "cursor-awareness-nostamp-"));
    const result = await checkCursorUpdateAwareness(cwd, {
      stamp: true,
      offline: true,
      bundledInventoryDirs: emptyBundle(),
    });
    expect(result.status).toBe("error");
    expect(result.inventoryRoot).toBeNull();
    expect(existsSync(path.join(cwd, ".cursor", "context", "config.json"))).toBe(false);
  });

  it("flags a named changelog feature the inventory omits and does not rewrite inventory", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "cursor-awareness-keyword-"));
    const recentDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    writeInventory(
      cwd,
      `Living audit; last refreshed **${recentDate}**.\n\n| ID | Status | Action |\n|----|--------|--------|\n| A1 | ✅ Done | Fix |\n`,
    );
    const inventoryPath = path.join(cwd, "docs", "cursor-native-audit.md");
    const before = readFileSync(inventoryPath, "utf8");

    const result = await checkCursorUpdateAwareness(cwd, {
      changelogBody: "2.0.14",
      notesBody: WIDGET_NOTES,
    });
    expect(result.applyRecommended).toBe(false);
    expect(result.fieldReportRecommended).toBe(false);
    expect(result.status).toBe("gaps-found");
    expect(result.gaps.some((g) => g.id === "feature-keyword-miss:widgetforge")).toBe(true);
    expect(result.gaps.some((g) => g.id === "feature-keyword-miss:goal")).toBe(true);
    expect(readFileSync(inventoryPath, "utf8")).toBe(before);
  });

  it("does not flag a changelog heading already listed in the features map", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "cursor-awareness-known-feature-"));
    const recentDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    writeInventory(
      cwd,
      `Living audit; last refreshed **${recentDate}**.\n\n| ID | Status | Action |\n|----|--------|--------|\n| A1 | ✅ Done | Fix |\n`,
    );

    writeConfig(cwd, { lastSeenCursorVersion: "2.0.13", feed: CURSOR_UPDATE_FEED });
    const result = await checkCursorUpdateAwareness(cwd, {
      changelogBody: "2.0.14",
      notesBody: WIDGET_NOTES,
    });
    // "Plans" is in the features map; "WidgetForge" is not.
    expect(result.gaps.some((g) => g.id === "feature-keyword-miss:widgetforge")).toBe(true);
    expect(result.applyRecommended).toBe(false);
    expect(result.gaps.some((g) => g.id === "feature-keyword-miss:plans")).toBe(false);
  });

  it("does not stamp under caller cwd across a nested .git boundary", async () => {
    const kitroot = mkdtempSync(path.join(tmpdir(), "cursor-awareness-nostamp-git-"));
    writeInventory(
      kitroot,
      "Living audit; last refreshed **2026-07-19**.\n\n| ID | Status | Action |\n|----|--------|--------|\n| Z9 | Open | Foreign kit action that the consumer does not own |\n",
    );
    mkdirSync(path.join(kitroot, ".git"), { recursive: true });
    const nestedCwd = path.join(kitroot, "consumer-app", "src");
    mkdirSync(nestedCwd, { recursive: true });
    mkdirSync(path.join(kitroot, "consumer-app", ".git"), { recursive: true });

    const result = await checkCursorUpdateAwareness(nestedCwd, {
      stamp: true,
      offline: true,
      bundledInventoryDirs: emptyBundle(),
    });
    expect(result.status).toBe("error");
    expect(result.inventoryRoot).toBeNull();
    expect(existsSync(path.join(nestedCwd, ".cursor", "context", "config.json"))).toBe(false);
  });

  it("runs in a consumer without docs/ from the CLI package copy (prefs and stamp stay in the project)", async () => {
    const consumer = mkdtempSync(path.join(tmpdir(), "cursor-awareness-consumer-"));
    mkdirSync(path.join(consumer, ".git"), { recursive: true });
    mkdirSync(path.join(consumer, ".cursor", "context"), { recursive: true });
    writeFileSync(
      path.join(consumer, ".cursor", "context", "config.json"),
      JSON.stringify({ cursorUpdateCheck: { enabled: true, intervalDays: 7 } }),
      "utf8",
    );
    const nested = path.join(consumer, "src", "app");
    mkdirSync(nested, { recursive: true });
    const recentDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const bundle = fakeBundle(
      `Living audit; last refreshed **${recentDate}**.\n\n| ID | Status | Action |\n|----|--------|--------|\n| A7 | Open | Kit work |\n`,
    );

    const result = await checkCursorUpdateAwareness(nested, {
      respectPrefs: true,
      stamp: true,
      changelogBody: "2.0.13",
      bundledInventoryDirs: [path.join(path.dirname(bundle), "missing"), bundle],
    });
    expect(result.status).not.toBe("error");
    expect(result.status).not.toBe("skipped-disabled");
    expect(result.inventorySource).toBe("package");
    expect(result.inventoryRoot).toBe(path.resolve(bundle));
    expect(result.inventoryPath).toBe("cursor-native-audit.md");
    expect(result.configRoot).toBe(path.resolve(consumer));
    expect(result.openActionIds).toEqual(["A7"]);
    const kitAction = result.gaps.find((g) => g.id === "open-action-A7");
    expect(kitAction?.severity).toBe("info");
    expect(kitAction?.suggestedRoute).toBe("none");
    expect(result.gaps.some((g) => g.id === "features-map-missing")).toBe(false);
    expect(result.latestCursorVersion).toBeTruthy();

    const cfg = JSON.parse(
      readFileSync(path.join(consumer, ".cursor", "context", "config.json"), "utf8"),
    ) as { cursorUpdateCheck: { enabled: boolean; lastCheckedAt: string | null } };
    expect(cfg.cursorUpdateCheck.enabled).toBe(true);
    expect(cfg.cursorUpdateCheck.lastCheckedAt).toBeTruthy();
    expect(existsSync(path.join(nested, ".cursor"))).toBe(false);
    expect(existsSync(path.join(bundle, ".cursor"))).toBe(false);
  });

  it("prefers the checkout docs/ inventory over the CLI package copy", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "cursor-awareness-repo-wins-"));
    writeInventory(
      cwd,
      "Living audit; last refreshed **2026-07-19**.\n\n| ID | Status | Action |\n|----|--------|--------|\n| A4 | Open | Align hooks |\n",
    );
    const bundle = fakeBundle("last refreshed **2026-07-19**\n");
    const result = await checkCursorUpdateAwareness(cwd, {
      offline: true,
      bundledInventoryDirs: [bundle],
    });
    expect(result.inventorySource).toBe("repo");
    expect(result.inventoryRoot).toBe(path.resolve(cwd));
    expect(result.gaps.find((g) => g.id === "open-action-A4")?.suggestedRoute).toBe("backlog-add");
  });

  it("locates the packaged copy beside dist/ and beside src/ in dev", () => {
    const pkg = path.join(tmpdir(), "pkg-root");
    const fromDist = bundledInventoryDirs(pathToFileURL(path.join(pkg, "dist", "index.js")).href);
    expect(fromDist[0]).toBe(path.join(pkg, "cursor-audit"));
    const fromSrc = bundledInventoryDirs(
      pathToFileURL(path.join(pkg, "src", "lifecycle", "cursor-update-awareness.ts")).href,
    );
    expect(fromSrc).toContain(path.join(pkg, "cursor-audit"));
  });
});
