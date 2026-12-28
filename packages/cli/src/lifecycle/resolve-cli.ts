import { type AgentKitManifest, MANIFEST_RELATIVE_PATH } from "../manifest/types.js";
import {
  DEFAULT_REGISTRY_REF,
  DEFAULT_REGISTRY_URL,
  defaultRefOf,
  isDefaultRegistryUrl,
  type ResolvedRegistry,
  recordedRegistryRef,
  resolveRegistryRoot,
  usesLocalRegistry,
} from "../registry/resolve.js";
import { KIT_PATHS } from "../utils/kit-paths.js";
import { logger } from "../utils/logger.js";
import { compareSemver, normalizeSemver, readLocalKitVersion } from "./check-updates.js";
import { KIT_VERSION } from "./version.js";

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
  const url = options.url ?? fromManifest?.url;
  const recordedRef = fromManifest && recordedRegistryRef({ url, ref: fromManifest.ref });
  // A committed manifest can point the registry at any https URL; say so before
  // any fetch so the source is never silent. --url / --registry take precedence.
  if (!options.registry && !options.url && fromManifest?.url) {
    const ref = options.ref ?? recordedRef ?? defaultRefOf(fromManifest.url);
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
    registryUrl: url,
    registryRef: options.ref ?? recordedRef,
    refresh: options.refresh,
  });
}

/** `v7.0.0`, or `next-v7.0.0-rc.1`, the public tag of a prerelease. */
const VERSION_TAG = /^(?:next-)?(v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

/** Command that moves a pinned registry back to the ref every release publishes. */
export const MOVE_PIN_COMMAND = `agent-kit update --ref ${DEFAULT_REGISTRY_REF}`;

/**
 * The manifest's `registry.ref` when it is a version tag older than `version`, else null. An
 * update from it installs the files of that tag. A tag newer than the CLI is the stale-CLI
 * guard's case, whose remedy is another CLI and not another ref.
 */
export function olderPinnedRef(
  manifest: AgentKitManifest | null | undefined,
  version: string,
): string | null {
  const ref = manifest?.registry?.ref;
  const tagged = ref && VERSION_TAG.exec(ref)?.[1];
  return tagged && compareSemver(tagged, version) < 0 ? ref : null;
}

/** {@link olderPinnedRef}, or null when flags, env or cwd choose the files instead of the pin. */
export async function blockingPinnedRef(options: {
  cwd: string;
  registry?: string;
  ref?: string;
  manifest: AgentKitManifest;
  version: string;
}): Promise<string | null> {
  if (options.ref) return null;
  const pinned = olderPinnedRef(options.manifest, options.version);
  if (!pinned) return null;
  const local = await usesLocalRegistry({ cwd: options.cwd, registryPath: options.registry });
  return local ? null : pinned;
}

/** Thrown by performInstall; `update` returns the same text as its refusal. */
export class PinnedRefError extends Error {
  constructor(ref: string, command: "install" | "update") {
    super(
      [
        `${MANIFEST_RELATIVE_PATH} pins registry.ref to ${ref}, so this ${command} would install the files of ${ref}, not of v${KIT_VERSION}. Nothing was written.`,
        `To move to the current release: agent-kit ${command} --ref ${DEFAULT_REGISTRY_REF}`,
        `To install ${ref} again on purpose: agent-kit ${command} --ref ${ref}`,
      ].join("\n"),
    );
    this.name = "PinnedRefError";
  }
}

/**
 * Version to record in the manifest. With `--ref` the operator chose the files, so it is theirs,
 * which can be older than this CLI.
 */
export async function versionToRecord(
  registry: ResolvedRegistry,
  options: { ref?: string; allowStaleCli?: boolean },
): Promise<string> {
  if (!options.ref || options.allowStaleCli || registry.source !== "remote-cache") {
    return KIT_VERSION;
  }
  const chosen = await readLocalKitVersion(registry.root);
  return (chosen && normalizeSemver(chosen)) || KIT_VERSION;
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
