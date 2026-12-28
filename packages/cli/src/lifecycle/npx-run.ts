/**
 * How this CLI process was started, for output that names a command to run next.
 *
 * `npx missionkit@latest …` runs the CLI out of npm's exec cache
 * (`<cache>/_npx/<hash>/node_modules/…`) and puts that cache's `.bin` first on
 * PATH for the child only. Once npx exits, neither `agent-kit` nor `missionkit`
 * is on the user's PATH, so a hint must print the npx form, and a PATH hit
 * inside the cache is not a global install.
 *
 * The decision comes from paths only. npm's env hints (`npm_command=exec`,
 * `npm_lifecycle_event=npx`) are inherited by every child process, so a global
 * CLI started from an npx-run script would otherwise be mistaken for npx.
 */
import path from "node:path";
import { KIT_VERSION } from "./version.js";

/**
 * The npx command for the release channel of `version`. A release candidate is published under
 * npm's `next` tag (`ci.yml`); `latest` would send its user back to the previous major.
 */
export function npxCliPrefix(version: string): string {
  return `npx missionkit@${version.includes("-") ? "next" : "latest"}`;
}

/** Command prefix printed in hints when the CLI runs from npx. */
export const NPX_CLI_PREFIX = npxCliPrefix(KIT_VERSION);

/** Binary names this CLI ships under. */
export type CliBinName = "agent-kit" | "missionkit";

/** Set by `packages/missionkit/bin.js`, which runs this CLI's dist/index.js directly. */
export const INVOKED_AS_ENV = "MISSIONKIT_INVOKED_AS";

export interface CliInvocation {
  /** Binary name passed by the `missionkit` wrapper (see INVOKED_AS_ENV). */
  invokedAs?: string;
  /** `process.argv[1]`: the script or bin link that started the CLI. */
  argv1?: string;
}

let capturedInvokedAs: string | undefined;

/**
 * Read the wrapper's binary name once at startup and remove it from `env`, so
 * processes this CLI starts (a global `agent-kit` from a hook, a worker) do not
 * inherit it. Returns the captured value.
 */
export function captureInvokedAs(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env[INVOKED_AS_ENV];
  if (value !== undefined) {
    capturedInvokedAs = value;
    delete env[INVOKED_AS_ENV];
  }
  return capturedInvokedAs;
}

function currentInvocation(): CliInvocation {
  return { invokedAs: capturedInvokedAs, argv1: process.argv[1] };
}

/** True when `p` lies inside an npm exec cache (`_npx` path segment, either separator). */
export function isNpxCachePath(p: string | null | undefined): boolean {
  if (!p) return false;
  return p.split(/[\\/]+/).includes("_npx");
}

/**
 * Copy of `env` whose PATH leaves out npx cache entries, for a PATH lookup of
 * the CLI the hooks would run (npx's `.bin` is gone once npx exits).
 */
export function withoutNpxCachePath(
  env: NodeJS.ProcessEnv = process.env,
  delimiter: string = path.delimiter,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of ["PATH", "Path", "path"]) {
    const value = env[key];
    if (typeof value !== "string") continue;
    out[key] = value
      .split(delimiter)
      .filter((dir) => !isNpxCachePath(dir))
      .join(delimiter);
  }
  return out;
}

/** True when the running CLI was started from npm's npx cache. */
export function isNpxRun(invocation: CliInvocation = currentInvocation()): boolean {
  return isNpxCachePath(invocation.argv1);
}

function knownBinName(raw: string | undefined): CliBinName | null {
  const base = (raw ?? "")
    .split(/[\\/]/)
    .pop()
    ?.replace(/\.(cmd|exe|bat|ps1|js)$/i, "")
    .toLowerCase();
  return base === "missionkit" || base === "agent-kit" ? base : null;
}

/**
 * Binary name the user typed: the bin link in argv[1] when it is one of ours,
 * else the name the `missionkit` wrapper passed, else `agent-kit`.
 */
export function invokedBinName(invocation: CliInvocation = currentInvocation()): CliBinName {
  return knownBinName(invocation.argv1) ?? knownBinName(invocation.invokedAs) ?? "agent-kit";
}

/**
 * A runnable command line for `subcommand` in the user's shell: the npx form
 * when this process runs from npx, else the binary the user typed.
 */
export function cliCommand(
  subcommand: string,
  invocation: CliInvocation = currentInvocation(),
): string {
  const prefix = isNpxRun(invocation) ? NPX_CLI_PREFIX : invokedBinName(invocation);
  return subcommand ? `${prefix} ${subcommand}` : prefix;
}
