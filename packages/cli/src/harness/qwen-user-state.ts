/**
 * What this person's Qwen Code decided about a folder, read from the files it keeps in
 * `~/.qwen` (Qwen Code 0.30.8). Read-only: `qwen` is never run.
 */
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isPlainObject } from "../generator/claude-session-start-hook.js";

export function qwenHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.QWEN_HOME ? path.resolve(env.QWEN_HOME) : path.join(env.HOME || homedir(), ".qwen");
}

/** A JSON object from a file; `{}` when it is missing or not plain JSON. */
async function readObject(file: string): Promise<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(await readFile(file, "utf8"));
    return isPlainObject(value) ? value : {};
  } catch {
    return {};
  }
}

function variants(dir: string): string[] {
  const resolved = path.resolve(dir);
  try {
    return [...new Set([resolved, realpathSync(resolved)])];
  } catch {
    return [resolved];
  }
}

/** Deepest rule that covers the folder; "do not trust" wins a tie. */
function isTrusted(rules: Record<string, unknown>, rootDir: string): boolean {
  let best = { depth: -1, trusted: false };
  for (const [rulePath, level] of Object.entries(rules)) {
    if (level !== "TRUST_FOLDER" && level !== "TRUST_PARENT" && level !== "DO_NOT_TRUST") continue;
    const trusted = level !== "DO_NOT_TRUST";
    for (const rule of variants(level === "TRUST_PARENT" ? path.dirname(rulePath) : rulePath)) {
      const covers = variants(rootDir).some((dir) => {
        const rel = path.relative(rule, dir);
        return rel === "" || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== "..");
      });
      const depth = rule.split(path.sep).filter(Boolean).length;
      if (covers && (depth > best.depth || (depth === best.depth && !trusted))) {
        best = { depth, trusted };
      }
    }
  }
  return best.trusted;
}

export interface QwenHooksDecision {
  /**
   * - `untrusted`: folder trust is on and this folder has none, so no project hook runs;
   * - `undecided`: Qwen Code has not asked about the hooks yet;
   * - `rejected`: the person said no;
   * - `allowed`: approved, or the folder is trusted. An approval covers the exact hooks it was
   *   given for; whether they changed since is not checked here (Qwen Code then asks again).
   */
  state: "untrusted" | "undecided" | "rejected" | "allowed";
  approvalsPath: string;
}

export async function readQwenHooksDecision(
  rootDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<QwenHooksDecision> {
  const home = qwenHome(env);
  const approvalsPath = env.QWEN_CODE_HOOK_APPROVALS_PATH || path.join(home, "hookApprovals.json");
  const trustPath = env.QWEN_CODE_TRUSTED_FOLDERS_PATH || path.join(home, "trustedFolders.json");
  const [settings, approvals, rules] = await Promise.all([
    readObject(path.join(home, "settings.json")),
    readObject(approvalsPath),
    readObject(trustPath),
  ]);
  const security = isPlainObject(settings.security) ? settings.security : {};
  const folderTrust = isPlainObject(security.folderTrust) ? security.folderTrust : {};
  const trustOn = folderTrust.enabled === true;
  const trusted = trustOn && isTrusted(rules, rootDir);

  const record = approvals[path.resolve(rootDir)];
  const status = isPlainObject(record) ? record.status : undefined;
  if (trustOn && !trusted) return { state: "untrusted", approvalsPath };
  if (status === "rejected") return { state: "rejected", approvalsPath };
  if (status === "approved" || trusted) return { state: "allowed", approvalsPath };
  return { state: "undecided", approvalsPath };
}
