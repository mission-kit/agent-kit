/**
 * Bounded git runner for the plan owner record: argument arrays only, no
 * prompt, a hard timeout. Unlike `execFile`'s timeout, the timeout here ends
 * git's transport children too (own process group), so a hung remote cannot
 * hold the caller past its limit.
 */

import { spawn } from "node:child_process";

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/** Repository redirections a git hook exports; they must not pick the repository here. */
const REPO_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
];

export interface OwnerGitOptions {
  cwd: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  input?: string;
}

export interface OwnerGitResult {
  /** Exit code; null when git did not end by itself (see `failure`). */
  code: number | null;
  stdout: Buffer;
  stderr: string;
  failure: "timeout" | "output too large" | "git not runnable" | null;
}

export function runOwnerGit(
  args: readonly string[],
  opts: OwnerGitOptions,
): Promise<OwnerGitResult> {
  const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env) };
  for (const name of REPO_ENV) delete env[name];
  env.GIT_TERMINAL_PROMPT = "0";
  env.GCM_INTERACTIVE = "never";
  env.SSH_ASKPASS_REQUIRE = "never";
  // An empty value stops the fallback to a graphical askpass.
  env.GIT_ASKPASS ??= "";
  env.LC_ALL = "C";
  const group = process.platform !== "win32";
  return new Promise((resolve) => {
    const out: Buffer[] = [];
    let size = 0;
    let stderr = "";
    let settled = false;
    // Its own session: no controlling terminal, so ssh cannot prompt either.
    const child = spawn("git", [...args], {
      cwd: opts.cwd,
      env,
      detached: group,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const settle = (code: number | null, failure: OwnerGitResult["failure"]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out), stderr, failure });
    };
    const stop = (failure: OwnerGitResult["failure"]) => {
      if (settled) return;
      try {
        if (group && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      child.stdout.destroy();
      child.stderr.destroy();
      settle(null, failure);
    };
    const timer = setTimeout(() => stop("timeout"), Math.max(1, opts.timeoutMs));
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) stop("output too large");
      else out.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8");
    });
    child.on("error", () => settle(null, "git not runnable"));
    child.on("close", (code) => settle(code, code === null ? "git not runnable" : null));
    child.stdin.on("error", () => undefined);
    child.stdin.end(opts.input ?? "");
  });
}
