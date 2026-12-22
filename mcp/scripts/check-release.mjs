#!/usr/bin/env node
/**
 * Post-release check for the remote MCP server: the release tag, mcp/server.json, the live
 * serverInfo.version and the official registry latest must name the same version.
 *
 * Usage: node mcp/scripts/check-release.mjs [--version X.Y.Z] [--attempts N] [--delay-ms MS]
 *
 * The version comes from --version or from a vX.Y.Z GITHUB_REF_NAME. Reads only: one
 * `initialize` and one `tools/list` on the endpoint, two registry reads (the tag version
 * and `latest`). Exit 0 when
 * consistent, 1 with one line per problem otherwise.
 * Runbook: docs/mcp-deploy.md ("Check a release").
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const MCP_ENDPOINT = "https://mcp.missionkit.io/mcp";
export const REGISTRY_SERVERS = "https://registry.modelcontextprotocol.io/v0/servers";

/** Registry URL of one version of a server (`latest` or X.Y.Z); not paged, unlike search. */
export function registryVersionUrl(name, version) {
  return `${REGISTRY_SERVERS}/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`;
}
const OFFICIAL = "io.modelcontextprotocol.registry/official";

export function parseArgs(argv, env = {}) {
  const out = { version: "", attempts: 1, delayMs: 10000 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--version") out.version = argv[++i] ?? "";
    else if (arg === "--attempts") out.attempts = Number(argv[++i]);
    else if (arg === "--delay-ms") out.delayMs = Number(argv[++i]);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!out.version && /^v\d+\.\d+\.\d+$/.test(env.GITHUB_REF_NAME ?? "")) {
    out.version = env.GITHUB_REF_NAME.slice(1);
  }
  if (!/^\d+\.\d+\.\d+$/.test(out.version)) {
    throw new Error("version must be X.Y.Z (pass --version or run on a vX.Y.Z tag)");
  }
  if (!Number.isInteger(out.attempts) || out.attempts < 1) {
    throw new Error("--attempts must be a positive integer");
  }
  if (!Number.isInteger(out.delayMs) || out.delayMs < 0) {
    throw new Error("--delay-ms must be a non-negative integer");
  }
  return out;
}

/**
 * Problems across the four sources, empty when they all carry `version`. `listed` and
 * `latest` are the registry answers for the exact version and for `latest` (null on 404).
 */
export function releaseProblems({ version, serverJson, initialize, toolsList, listed, latest }) {
  const problems = [];
  if (serverJson?.version !== version) {
    problems.push(`mcp/server.json is ${serverJson?.version ?? "missing"}, the tag is ${version}`);
  }

  const served = initialize?.result?.serverInfo?.version;
  if (served !== version) {
    problems.push(`live serverInfo.version is ${served ?? "missing"}, the tag is ${version}`);
  }
  const tools = toolsList?.result?.tools;
  if (!Array.isArray(tools) || tools.length === 0)
    problems.push("live tools/list returned no tools");
  else if (tools.some((tool) => tool?.annotations?.readOnlyHint !== true)) {
    problems.push("a live tool is not annotated readOnlyHint: true");
  }

  const name = serverJson?.name ?? "the server";
  if (listed?.server?.version !== version)
    problems.push(`registry does not list ${name} ${version}`);
  const latestVersion = latest?.server?.version;
  if (latestVersion !== version || latest?._meta?.[OFFICIAL]?.isLatest !== true) {
    problems.push(`registry latest is ${latestVersion ?? "none"}, the tag is ${version}`);
  }
  return problems;
}

async function rpc(endpoint, method, params, id) {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
    signal: AbortSignal.timeout(15000),
  });
  return res.json();
}

async function readSources(version, serverJson) {
  const initialize = await rpc(
    MCP_ENDPOINT,
    "initialize",
    {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "check-release", version },
    },
    1,
  );
  const toolsList = await rpc(MCP_ENDPOINT, "tools/list", undefined, 2);
  const listed = await registryGet(registryVersionUrl(serverJson.name, version));
  const latest = await registryGet(registryVersionUrl(serverJson.name, "latest"));
  return { initialize, toolsList, listed, latest };
}

async function registryGet(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`registry answered ${res.status} for ${url}`);
  return res.json();
}

async function main() {
  const { version, attempts, delayMs } = parseArgs(process.argv.slice(2), process.env);
  const here = dirname(fileURLToPath(import.meta.url));
  const serverJson = JSON.parse(readFileSync(join(here, "..", "server.json"), "utf8"));
  let problems = [];
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, delayMs));
    try {
      const sources = await readSources(version, serverJson);
      problems = releaseProblems({ version, serverJson, ...sources });
    } catch (error) {
      problems = [`request failed: ${error.message}`];
    }
    if (problems.length === 0) {
      console.log(
        `check-release: ${serverJson.name} ${version}: tag, server.json, live server and registry latest agree`,
      );
      return;
    }
  }
  for (const problem of problems) console.error(`check-release: ${problem}`);
  process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(`check-release: ${error.message}`);
    process.exit(1);
  });
}
