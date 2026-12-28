/**
 * Where dashboard.html gets the kit paths it shows and copies: `kitPaths` of the snapshot
 * (docs/mission-control-embedding.md, "Kit paths"). The page's script runs in node:vm with a
 * stub DOM, so these tests read the HTML it renders and the text it copies.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import { beforeAll, describe, expect, it } from "vitest";
import { SNAPSHOT_KIT_PATHS } from "../../../../dashboard/lib/semantic-model.mjs";
import { kitPathAt } from "../migrate/mapping.js";
import { importAtKitRoot, TESTED_KIT_ROOTS } from "../test-support/kit-root.js";
import { makeTempDirSync } from "../test-support/temp-dir.js";

const repoRoot = resolve(fileURLToPath(import.meta.url), "../../../../..");
const dashboardHtml = readFileSync(join(repoRoot, "dashboard/dashboard.html"), "utf8");
const pageScript = dashboardHtml.slice(
  dashboardHtml.lastIndexOf("<script>") + "<script>".length,
  dashboardHtml.lastIndexOf("</script>"),
);

type Snapshot = Record<string, unknown> & { kitPaths?: Record<string, string> };

/** The page's main script with the DOM it touches replaced by stubs. */
function openPage() {
  const elements = new Map<string, Record<string, unknown>>();
  const element = (id: string) => {
    const known = elements.get(id);
    if (known) return known;
    const store: Record<string | symbol, unknown> = {
      innerHTML: "",
      textContent: "",
      value: "",
      style: {},
      dataset: {},
      children: [],
      parentElement: null,
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      querySelectorAll: () => [],
    };
    // Any other member is a method that does nothing.
    const made = new Proxy(store, { get: (t, k) => (k in t ? t[k] : () => null) });
    elements.set(id, made);
    return made;
  };
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
  const copied: Record<string, unknown>[] = [];
  const errors: unknown[][] = [];
  const page: Record<string, unknown> = {
    __MISSION_CONTROL_ACTIONS__: {
      perform: async (action: Record<string, unknown>) => {
        copied.push({ ...action });
        return { ok: true };
      },
    },
    console: { ...console, error: (...args: unknown[]) => errors.push(args) },
    document: {
      getElementById: element,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => element("(new)"),
      addEventListener() {},
      body: element("(body)"),
      documentElement: element("(html)"),
    },
    navigator: {},
    localStorage: storage,
    sessionStorage: storage,
    location: { href: "http://127.0.0.1:3333/", hash: "" },
    URL,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame() {},
    queueMicrotask() {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    fetch: async () => ({ ok: false }),
    EventSource: class {
      close() {}
    },
  };
  page.window = page;
  createContext(page);
  runInContext(pageScript, page);
  const run = (code: string) => runInContext(code, page);
  const text = () => [...elements.values()].map((e) => `${e.innerHTML}\n${e.textContent}`).join();
  return {
    run,
    copied,
    text,
    /** Render `snapshot`; everything the page shows, plus the texts of failing health checks. */
    show(snapshot: Snapshot): string {
      page.incoming = JSON.stringify(snapshot);
      run("data = JSON.parse(incoming); render();");
      expect(errors).toEqual([]);
      return `${text()}\n${run("JSON.stringify(HEALTH_CHECK_META)")}`;
    },
  };
}

/** The snapshot as an engine older than 1.16.0 sends it. */
function withoutKitPaths(snapshot: Snapshot): Snapshot {
  const { kitPaths: _dropped, ...rest } = snapshot;
  return rest;
}

/** Snapshots of an empty workspace (empty states) and of one with HANDOFF, memory and a plan. */
let snapshots: Snapshot[] = [];

beforeAll(() => {
  const home = makeTempDirSync("ak-page-home-");
  snapshots = [false, true].map((used) => {
    const repo = makeTempDirSync("ak-page-");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    if (used) {
      const write = (rel: string, body: string) => {
        mkdirSync(resolve(repo, rel, ".."), { recursive: true });
        writeFileSync(join(repo, rel), body);
      };
      write(
        SNAPSHOT_KIT_PATHS.handoff,
        "# HANDOFF\n\n- **Plan:** `a.plan.md`\n- **Gaps:** fix the test\n",
      );
      write(
        `${SNAPSHOT_KIT_PATHS.plans}/a.plan.md`,
        "---\nname: A\ntodos:\n  - id: t1\n    content: x\n    status: pending\n---\n",
      );
      write(`${SNAPSHOT_KIT_PATHS.memory}/plan-monitor-a.md`, "# wip\n");
      write(`${SNAPSHOT_KIT_PATHS.memoryErrors}/e.md`, "# Boom\n");
    }
    const out = execFileSync("node", [join(repoRoot, "dashboard/dashboard-data.mjs")], {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, HOME: home, MISSION_CONTROL_REPO_ROOT: repo, HOST: "127.0.0.1" },
    });
    return JSON.parse(out);
  });
}, 40_000);

describe("dashboard.html kit paths", () => {
  it("shows no kit path before the first snapshot", () => {
    const page = openPage();
    expect(page.text()).not.toMatch(/\.cursor|\.missionkit|undefined/);
    const body = dashboardHtml.slice(dashboardHtml.indexOf("<body"));
    expect(body.slice(0, body.indexOf("<script>"))).not.toMatch(/\.cursor|\.missionkit/);
  });

  it("shows the same page for a snapshot of an older engine, which sends no kitPaths", () => {
    for (const snapshot of snapshots) {
      const current = openPage().show(snapshot);
      expect(current).toContain(".cursor/context/config.json");
      expect(openPage().show(withoutKitPaths(snapshot))).toBe(current);
    }
    const page = openPage();
    page.show(withoutKitPaths(snapshots[0] as Snapshot));
    expect(page.run("JSON.stringify(OLD_ENGINE_KIT_PATHS)")).toBe(
      JSON.stringify(SNAPSHOT_KIT_PATHS),
    );
  });

  it("takes every path it shows from the snapshot", async () => {
    for (const root of TESTED_KIT_ROOTS) {
      const { SNAPSHOT_KIT_PATHS: kitPaths } = await importAtKitRoot(
        root,
        () => import("../../../../dashboard/lib/semantic-model.mjs"),
      );
      for (const snapshot of snapshots) {
        // What an engine with this root sends: its rows and messages name the root too.
        const text = JSON.stringify(withoutKitPaths(snapshot)).replaceAll(".cursor", root);
        const shown = openPage().show({ ...JSON.parse(text), kitPaths });
        expect(shown).toContain(`Session prefs in ${kitPathAt(root, "context/config.json")}`);
        expect(shown).toContain(`No plans under ${root}/plans/`);
        expect([...new Set(shown.match(/\.(?:cursor|missionkit)\b/g))]).toEqual([root]);
      }
    }
  });

  it("copies the paths of the snapshot on screen, also after it changed", async () => {
    const page = openPage();
    page.run("collectMissionConfigPayload = () => ({})");
    const [snapshot] = snapshots as [Snapshot];
    const kitPaths = { ...SNAPSHOT_KIT_PATHS, config: "moved/config.json" };
    for (const [sent, config] of [
      [snapshot, ".cursor/context/config.json"],
      [{ ...snapshot, kitPaths }, "moved/config.json"],
    ] as const) {
      page.show(sent);
      page.copied.length = 0;
      page.run("copyConfigSnippet('session'); copyStaticConfigSnippet('dogfood');");
      expect(page.copied).toMatchObject([
        { destination: config, toastMessage: `Copied config snippet - paste into ${config}` },
        {
          destination: config,
          toastMessage: `Copied config snippet - paste into ${config} (not writable via tab)`,
        },
      ]);
    }
  });

  it("escapes the paths like any other snapshot text", () => {
    const evil = "<img src=x onerror=alert(1)>";
    const kitPaths = Object.fromEntries(Object.keys(SNAPSHOT_KIT_PATHS).map((k) => [k, evil]));
    for (const snapshot of snapshots) {
      const page = openPage();
      page.show({ ...snapshot, kitPaths });
      expect(page.text()).toContain("&lt;img src=x");
      expect(page.text()).not.toContain(evil);
    }
  });

  it("asks only for paths the snapshot has", () => {
    const used = [...dashboardHtml.matchAll(/kitPath\('(\w+)'\)/g)].map((m) => m[1]);
    expect([...new Set(used)].sort()).toEqual(Object.keys(SNAPSHOT_KIT_PATHS).sort());
  });
});
