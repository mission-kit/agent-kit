import type { AgentKitManifest } from "../manifest/types.js";
import {
  DEFAULT_REGISTRY_REF,
  DEFAULT_REGISTRY_URL,
  isDefaultRegistryUrl,
  type ResolvedRegistry,
  resolveRegistryRoot,
} from "../registry/resolve.js";
import { KIT_PATHS } from "../utils/kit-paths.js";
import { logger } from "../utils/logger.js";

/** Shared registry resolution for install/add/update/diff. */
export async function resolveRegistryFromCli(options: {
  cwd: string;
  registry?: string;
  url?: string;
  ref?: string;
  refresh?: boolean;
  manifest?: AgentKitManifest | null;
}): Promise<ResolvedRegistry> {
  const fromManifest = options.manifest?.registry;
  // A committed manifest can point the registry at any https URL; say so before
  // any fetch so the source is never silent. --url / --registry take precedence.
  if (!options.registry && !options.url && fromManifest?.url) {
    const ref = options.ref ?? fromManifest.ref ?? DEFAULT_REGISTRY_REF;
    logger.info(`registry: ${fromManifest.url}@${ref} (from manifest)`);
    // Installs that recorded a pre-transfer URL (LEGACY_REGISTRY_URLS) name
    // the same registry as the current default and stay trusted.
    if (!isDefaultRegistryUrl(fromManifest.url)) {
      logger.warn(
        `registry url from ${KIT_PATHS.contract.manifest} is not the default ${DEFAULT_REGISTRY_URL}; verify you trust ${fromManifest.url}`,
      );
    }
  }
  return resolveRegistryRoot({
    cwd: options.cwd,
    registryPath: options.registry,
    registryUrl: options.url ?? fromManifest?.url,
    registryRef: options.ref ?? fromManifest?.ref,
    refresh: options.refresh,
  });
}

export const REGISTRY_CLI_ARGS = {
  registry: {
    type: "string" as const,
    description: "Local path to a kit checkout that contains registry/",
  },
  url: {
    type: "string" as const,
    description: "Remote registry git URL (default: public agent-kit)",
  },
  ref: {
    type: "string" as const,
    description: "Git ref for remote registry (branch or tag)",
  },
  refresh: {
    type: "boolean" as const,
    description: "Refresh cached remote registry",
    default: false,
  },
};
