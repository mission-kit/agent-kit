import { defineCommand } from "citty";
import { GENERATED_FILES } from "../generator/personalization.js";
import { HARNESSES, harnessesById } from "../harness/registry.js";
import type { HarnessId } from "../harness/types.js";
import { diffAgainstRegistry, summarizeDiff } from "../lifecycle/diff.js";
import { splitProtected } from "../lifecycle/protected.js";
import { REGISTRY_CLI_ARGS, resolveRegistryFromCli } from "../lifecycle/resolve-cli.js";
import { loadAgentKitManifest } from "../manifest/index.js";
import { MANIFEST_RELATIVE_PATH } from "../manifest/types.js";
import { canonicalizePackIds } from "../registry/client.js";
import { formatUnknownPack } from "../registry/pack-aliases.js";
import { logger } from "../utils/logger.js";

export const diffCommand = defineCommand({
  meta: {
    name: "diff",
    description: "Compare installed kit files to the registry (skips files you protected).",
  },
  args: {
    cwd: {
      type: "string",
      default: process.cwd(),
    },
    all: {
      type: "boolean",
      description: "Include matching files in the report",
      default: false,
    },
    ...REGISTRY_CLI_ARGS,
  },
  async run({ args }) {
    const manifest = await loadAgentKitManifest(args.cwd, { onWarning: logger.warn });
    if (!manifest) {
      logger.warn(`No ${MANIFEST_RELATIVE_PATH} — run agent-kit install first.`);
      return;
    }

    const registry = await resolveRegistryFromCli({
      cwd: args.cwd,
      registry: args.registry,
      url: args.url,
      ref: args.ref,
      refresh: args.refresh,
      manifest,
    });

    try {
      logger.info(`Registry: ${registry.root} (${registry.source})`);
      const packIds = await canonicalizePackIds(registry.root, manifest.packs);
      for (const { from, to } of packIds.rewrites) {
        logger.info(`Pack id '${from}' is a legacy id for '${to}'; agent-kit update rewrites it.`);
      }
      for (const id of packIds.unknown) logger.warn(formatUnknownPack(id, packIds.knownIds));
      const entries = await diffAgainstRegistry(registry.root, args.cwd, manifest);
      const summary = summarizeDiff(entries);

      console.log(
        `Summary: match=${summary.match} drift=${summary.drift} missing-local=${summary["missing-local"]} missing-registry=${summary["missing-registry"]} protected=${summary.protected}`,
      );

      const rows = args.all ? entries : entries.filter((e) => e.status !== "match");
      for (const e of rows) {
        console.log(`${e.status.padEnd(18)} ${e.path}`);
      }
      // The files for coding agents are generated, not copied from the registry.
      const harnesses = harnessesById((manifest.harnesses ?? []) as HarnessId[]);
      const reports = await Promise.all(harnesses.map((h) => h.report(args.cwd)));
      // A lead advisory is about this machine (no CLI for the hooks), not about the files.
      const advisories = reports.flat().filter((advisory) => !advisory.lead);
      for (const { text } of advisories) logger.warn(text);

      const { yours, kit } = splitProtected(manifest, [
        ...GENERATED_FILES,
        ...HARNESSES.flatMap((harness) => harness.owns),
      ]);
      const own = yours.length > 0 ? `${yours.length} by you (${yours.join(", ")})` : "0 by you";
      console.log(`Protected in ${MANIFEST_RELATIVE_PATH}: ${own}, ${kit.length} by the kit.`);
      if (rows.length === 0 && advisories.length === 0) logger.success("No drift (matches only).");
    } finally {
      await registry.unlock?.();
    }
  },
});
