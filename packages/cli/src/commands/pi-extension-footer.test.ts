/**
 * The kit pi extension (`packages/cli/pi/agent-kit.ts`) footer: `agent-kit statusline`
 * through `ctx.ui.setStatus`, and which binary it runs. Fakes on PATH stand in for the CLI,
 * under both names, so one installed on this machine is never used.
 *
 * The extension lives outside `src/` (its own tsconfig), so it is imported through a
 * computed specifier: a static import would pull it into this package's `rootDir`.
 */
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTempDirSync } from "../test-support/temp-dir.js";

type Handler = (event: unknown, ctx: unknown) => unknown;
interface ExtensionModule {
  default: (pi: unknown) => void;
  footerText: (stdout: string) => string | undefined;
  STATUS_KEY: string;
}

const EXTENSION = new URL("../../pi/agent-kit.ts", import.meta.url).href;

async function loadExtension(): Promise<ExtensionModule> {
  return (await import(EXTENSION)) as ExtensionModule;
}

/** Fake CLI: `paths` names the kit root, `hook` prints context, `statusline` logs stdin. */
function fakeCli(
  dir: string,
  root: string,
  statusline: string,
  statusExit = 0,
  names = ["missionkit", "agent-kit"],
): void {
  const script = [
    "#!/bin/sh",
    'case "$1" in',
    `  paths) printf '%s\\n' '{"schemaVersion":1,"kitVersion":"9.9.9","root":"${root}","commands":null,"skills":[]}' ;;`,
    "  hook) echo 'kit context' ;;",
    `  statusline) cat > '${root}/stdin.json'; echo "$@" > '${root}/argv.txt'; printf '${statusline}'; exit ${statusExit} ;;`,
    "  *) exit 2 ;;",
    "esac",
  ].join("\n");
  for (const name of names) writeBin(dir, name, `${script}\n`);
}

function writeBin(dir: string, name: string, text: string): void {
  writeFileSync(path.join(dir, name), text);
  chmodSync(path.join(dir, name), 0o755);
}

function fakePi(sessionName?: string) {
  const handlers = new Map<string, Handler>();
  const api = {
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    getCommands: () => [],
    registerCommand: () => {},
    getSessionName: () => sessionName,
  };
  return { api, handlers };
}

function fakeCtx(cwd: string, hasUI = true) {
  const statuses: [string, string | undefined][] = [];
  const notes: string[] = [];
  const ctx = {
    cwd,
    hasUI,
    ui: {
      notify: (message: string) => notes.push(message),
      setStatus: (key: string, text: string | undefined) => statuses.push([key, text]),
    },
  };
  return { ctx, statuses, notes };
}

describe("pi extension footer", () => {
  let savedPath: string | undefined;
  let binDir: string;
  let root: string;

  beforeEach(() => {
    savedPath = process.env.PATH;
    binDir = makeTempDirSync("pi-ext-bin-");
    root = makeTempDirSync("pi-ext-root-");
    process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ""}`;
  });

  afterEach(() => {
    process.env.PATH = savedPath;
  });

  it("takes the first line of the statusline output and drops an empty one", async () => {
    const { footerText } = await loadExtension();
    expect(footerText("\u001b[32mplan · 1/2 · running\u001b[0m\n")).toBe(
      "\u001b[32mplan · 1/2 · running\u001b[0m",
    );
    expect(footerText("\n")).toBeUndefined();
    expect(footerText("")).toBeUndefined();
  });

  it("sets the footer at session start from `agent-kit statusline --cwd <root>`", async () => {
    fakeCli(binDir, root, "\\033[32mplan · 1/2 · running\\033[0m\\n");
    const ext = await loadExtension();
    const { api, handlers } = fakePi("my-plan");
    ext.default(api);
    const { ctx, statuses } = fakeCtx(root);
    await handlers.get("session_start")?.({}, ctx);
    expect(statuses).toEqual([[ext.STATUS_KEY, "\u001b[32mplan · 1/2 · running\u001b[0m"]]);
    expect(readFileSync(path.join(root, "argv.txt"), "utf8").trim()).toBe(
      `statusline --cwd ${root}`,
    );
    expect(JSON.parse(readFileSync(path.join(root, "stdin.json"), "utf8"))).toEqual({
      cwd: root,
      session_name: "my-plan",
    });
  });

  it.each([
    ["only missionkit", ["missionkit"], null],
    ["another program called missionkit", ["agent-kit"], "#!/bin/sh\necho hello\n"],
    ["a missionkit that fails", ["agent-kit"], "#!/bin/sh\nexit 1\n"],
  ])("finds the CLI with %s", async (_name, names, other) => {
    fakeCli(binDir, root, "plan\\n", 0, names);
    if (other) writeBin(binDir, "missionkit", other);
    process.env.PATH = `${binDir}${path.delimiter}/bin`;
    const ext = await loadExtension();
    const { api, handlers } = fakePi();
    ext.default(api);
    const { ctx, statuses, notes } = fakeCtx(root);
    await handlers.get("session_start")?.({}, ctx);
    expect(statuses).toEqual([[ext.STATUS_KEY, "plan"]]);
    expect(notes).toEqual([]);
  });

  it("repaints after a turn ends", async () => {
    fakeCli(binDir, root, "plan · 2/2 · done\\n");
    const ext = await loadExtension();
    const { api, handlers } = fakePi();
    ext.default(api);
    const { ctx, statuses } = fakeCtx(root);
    await handlers.get("session_start")?.({}, ctx);
    handlers.get("turn_end")?.({}, ctx);
    await vi.waitFor(() => expect(statuses).toHaveLength(2));
    expect(statuses[1]).toEqual([ext.STATUS_KEY, "plan · 2/2 · done"]);
  });

  it("renders once more when a turn ends during a render", async () => {
    fakeCli(binDir, root, "plan · 1/1 · done\\n");
    const ext = await loadExtension();
    const { api, handlers } = fakePi();
    ext.default(api);
    const { ctx, statuses } = fakeCtx(root);
    await handlers.get("session_start")?.({}, ctx);
    handlers.get("turn_end")?.({}, ctx);
    handlers.get("agent_settled")?.({}, ctx); // arrives while the turn_end render runs
    await vi.waitFor(() => expect(statuses).toHaveLength(3));
    expect(statuses.every(([key]) => key === ext.STATUS_KEY)).toBe(true);
  });

  it("clears the footer silently when the CLI fails", async () => {
    fakeCli(binDir, root, "boom\\n", 3);
    const ext = await loadExtension();
    const { api, handlers } = fakePi();
    ext.default(api);
    const { ctx, statuses, notes } = fakeCtx(root);
    await handlers.get("session_start")?.({}, ctx);
    expect(statuses).toEqual([[ext.STATUS_KEY, undefined]]);
    expect(notes).toEqual([]);
  });

  it("sets no footer without a UI (print and JSON modes)", async () => {
    fakeCli(binDir, root, "plan · 0/1 · running\\n");
    const ext = await loadExtension();
    const { api, handlers } = fakePi();
    ext.default(api);
    const { ctx, statuses } = fakeCtx(root, false);
    await handlers.get("session_start")?.({}, ctx);
    expect(statuses).toEqual([]);
  });
});
