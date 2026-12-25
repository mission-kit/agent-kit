/**
 * Machine id: a random UUID kept in `~/.config/agent-kit/machine.json`, beside
 * the install registry (ADR 2026-12-19_cross-machine-plan-owner-record,
 * decision 3). Never derived from a hostname, a user name or `/etc/machine-id`.
 */

import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveInstallsFile } from "./store.js";

export const MACHINE_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function resolveMachineFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(path.dirname(resolveInstallsFile(env)), "machine.json");
}

/** The stored id, or null when this machine has none yet. Creates nothing. */
export async function readMachineId(file = resolveMachineFile()): Promise<string | null> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  let id: unknown;
  try {
    id = (JSON.parse(raw) as { machineId?: unknown } | null)?.machineId;
  } catch {
    id = undefined;
  }
  if (typeof id === "string" && MACHINE_ID_RE.test(id)) return id;
  throw new Error(`${file} holds no valid machine id; move it aside to get a new one.`);
}

/** The stored id, created on first use. Two first callers end with the same id. */
export async function ensureMachineId(file = resolveMachineFile()): Promise<string> {
  const existing = await readMachineId(file);
  if (existing) return existing;
  await mkdir(path.dirname(file), { recursive: true });
  const machineId = randomUUID();
  const tmp = `${file}.${process.pid}.${machineId}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify({ machineId }, null, 2)}\n`, { mode: 0o600 });
    // link() fails when the file exists, so a concurrent first caller wins whole.
    await link(tmp, file);
    return machineId;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const winner = await readMachineId(file);
    if (!winner) throw err;
    return winner;
  } finally {
    await rm(tmp, { force: true });
  }
}
