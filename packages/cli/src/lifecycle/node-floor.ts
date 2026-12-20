/**
 * Node floor notice. `engines.node` is ">=22.12"; npm only prints a raw
 * EBADENGINE warning below it and the CLI starts anyway. Print one plain
 * message with the running version, the floor and the ways to get a
 * supported Node, then continue (the floor is not enforced at runtime).
 */
import {
  isNodeVersionOk,
  MIN_NODE_MAJOR,
  MIN_NODE_VERSION_LABEL,
} from "../readiness/env-checks.js";

export function nodeFloorMessage(nodeVersion: string): string | null {
  if (isNodeVersionOk(nodeVersion)) return null;
  return [
    `Agent Kit CLI needs Node.js ${MIN_NODE_VERSION_LABEL} or newer; this is ${nodeVersion}. Commands may fail until you upgrade.`,
    `  Get a supported Node, then rerun: \`mise use -g node@${MIN_NODE_MAJOR}\`, \`nvm install ${MIN_NODE_MAJOR}\`, or the installer at https://nodejs.org`,
  ].join("\n");
}

export interface NodeFloorWarnOptions {
  nodeVersion?: string;
  /** Print only to an interactive stderr: hooks and CI pipes stay quiet. */
  stderrIsTTY?: boolean;
  write?: (text: string) => void;
}

export function warnIfNodeBelowFloor(options: NodeFloorWarnOptions = {}): boolean {
  const isTTY = options.stderrIsTTY ?? Boolean(process.stderr.isTTY);
  if (!isTTY) return false;
  const message = nodeFloorMessage(options.nodeVersion ?? process.version);
  if (!message) return false;
  (options.write ?? ((text: string) => process.stderr.write(text)))(`${message}\n`);
  return true;
}
