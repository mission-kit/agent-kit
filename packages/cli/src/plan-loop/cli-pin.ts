/**
 * CLI pin for a dispatched agent session (ADR
 * 2026-12-19_headless-worker-backend-inheritance.md point 2): while the
 * session runs, `agent-kit` on the agent's PATH is this engine (same node,
 * same entry script), not a version-manager shim that may be older and lack
 * a backend the driver uses. A one-line shim goes in a private temporary
 * directory that is put first on PATH; `AGENT_KIT_BIN` names it.
 */
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const AGENT_KIT_BIN_ENV = "AGENT_KIT_BIN";
const SHIM_DIR_PREFIX = "agent-kit-bin-";

export interface CliPinOptions {
  /** Engine entry script (default: the bundled `dist/index.js` this code runs from). */
  entry?: string | null;
  /** Node binary that runs the entry (default: `process.execPath`). */
  execPath?: string;
  platform?: NodeJS.Platform;
  /** Parent of the temporary shim directory (default: `os.tmpdir()`). */
  tmpRoot?: string;
  /** Environment to pin (default: `process.env`, which every backend's child inherits). */
  env?: NodeJS.ProcessEnv;
}

export interface CliPin {
  /** The shim path exported as `AGENT_KIT_BIN`, or null when nothing was pinned. */
  bin: string | null;
  /** One operator line when the pin was skipped on purpose (Windows), else null. */
  note: string | null;
  /** Restore PATH / AGENT_KIT_BIN and remove the shim directory. Idempotent. */
  release: () => void;
}

/**
 * The engine's entry script: `index.js` beside the bundled module this code
 * runs from. tsup splits the build into `dist/chunk-*.js` files that do not
 * run the CLI on their own, so the module's own path is never the entry. A
 * source run (`tsx src/...`) has no runnable entry and returns null (no pin).
 */
export function engineEntry(moduleUrl: string = import.meta.url): string | null {
  let file: string;
  try {
    file = fileURLToPath(moduleUrl);
  } catch {
    return null;
  }
  if (!/\.m?js$/.test(file)) return null;
  const entry = path.join(path.dirname(file), "index.js");
  return existsSync(entry) ? entry : null;
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** POSIX sh shim that runs the engine with the driver's node. */
export function shimScript(execPath: string, entry: string): string {
  return `#!/bin/sh\nexec ${shQuote(execPath)} ${shQuote(entry)} "$@"\n`;
}

const NO_PIN: CliPin = { bin: null, note: null, release: () => {} };

export function pinAgentKitCli(opts: CliPinOptions = {}): CliPin {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") {
    return {
      ...NO_PIN,
      note: "CLI pin: skipped on Windows; agent-kit inside this session is the one on PATH.",
    };
  }
  const entry = opts.entry === undefined ? engineEntry() : opts.entry;
  if (!entry) return NO_PIN;
  const execPath = opts.execPath ?? process.execPath;
  let dir: string;
  try {
    // mkdtemp creates the directory with mode 0700.
    dir = mkdtempSync(path.join(opts.tmpRoot ?? os.tmpdir(), SHIM_DIR_PREFIX));
    const bin = path.join(dir, "agent-kit");
    writeFileSync(bin, shimScript(execPath, entry), { mode: 0o755 });
    chmodSync(bin, 0o755);
  } catch {
    // Fail-open: an unwritable tmp keeps today's PATH rather than failing the run.
    return NO_PIN;
  }
  const bin = path.join(dir, "agent-kit");
  const previousPath = env.PATH;
  const previousBin = env[AGENT_KIT_BIN_ENV];
  env.PATH = previousPath ? `${dir}${path.delimiter}${previousPath}` : dir;
  env[AGENT_KIT_BIN_ENV] = bin;
  let released = false;
  const cleanup = () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // A leftover shim in tmp is harmless.
    }
  };
  // An interrupted run exits without reaching `release`: still remove the shim.
  process.once("exit", cleanup);
  return {
    bin,
    note: null,
    release: () => {
      if (released) return;
      released = true;
      process.off("exit", cleanup);
      if (previousPath === undefined) delete env.PATH;
      else env.PATH = previousPath;
      if (previousBin === undefined) delete env[AGENT_KIT_BIN_ENV];
      else env[AGENT_KIT_BIN_ENV] = previousBin;
      cleanup();
    },
  };
}
