/** Git and file helpers of the migration. Without Git every query is empty. */
import { spawn } from "node:child_process";
import { lstat } from "node:fs/promises";

export interface GitResult {
  code: number;
  stdout: string;
}

export function git(root: string, args: readonly string[], input?: string): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = spawn("git", args, { cwd: root, stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", () => resolve({ code: 127, stdout: "" }));
    child.on("close", (code) =>
      resolve({ code: code ?? 1, stdout: Buffer.concat(chunks).toString("utf8") }),
    );
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

/** Records of a `-z` listing. */
export async function gitLines(root: string, args: readonly string[]): Promise<string[]> {
  const { code, stdout } = await git(root, args);
  return code === 0 ? stdout.split("\0").filter(Boolean) : [];
}

/** True for a symlink too, broken or not. */
export async function exists(abs: string): Promise<boolean> {
  return lstat(abs).then(
    () => true,
    () => false,
  );
}
