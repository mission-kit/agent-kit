import path from "node:path";
import { KIT_PATHS } from "../utils/kit-paths.js";

/**
 * Distribution manifest (.cursor/agent-kit.json).
 * Distinct from ProjectProfile in agent-kit.config.json (scan/wizard).
 * @see docs/agent-kit-manifest.md
 */
export interface AgentKitManifestRegistry {
  url?: string;
  ref?: string;
}

export interface AgentKitManifestOverride {
  path: string;
  replaces?: string;
  note?: string;
}

export interface AgentKitPersonalizationMetadata {
  contractVersion: number;
  generatorVersion: string;
  origin: "repository-profile";
  resultPath: string;
}

export interface AgentKitManifest {
  schemaVersion: 1;
  version: string;
  profile?: string;
  packs?: string[];
  skills?: string[];
  /**
   * Coding agents whose files `update` keeps current (`harness/registry.ts` ids). Empty means
   * the kit core only; absent means a CLI without the field wrote the manifest. Ids this CLI
   * does not know are kept.
   */
  harnesses?: string[];
  protected?: string[];
  overrides?: AgentKitManifestOverride[];
  registry?: AgentKitManifestRegistry;
  personalization?: AgentKitPersonalizationMetadata;
  installedAt?: string;
  /**
   * Top-level fields this CLI does not understand (e.g. written by a newer
   * CLI). Kept in memory so saveManifest writes them back instead of dropping
   * them; never serialized under this key.
   */
  unknownFields?: Record<string, unknown>;
}

export const MANIFEST_RELATIVE_PATH = KIT_PATHS.contract.manifest;
export const MANIFEST_FILENAME = path.posix.basename(MANIFEST_RELATIVE_PATH);
export const MANIFEST_SCHEMA_VERSION = 1 as const;

/** Session state under the context folder; kit templates and `config.example.json` stay installable. */
export const CONTEXT_SESSION_GLOBS: readonly string[] = [
  KIT_PATHS.contract.config,
  `${KIT_PATHS.local.current}/**`,
  `${KIT_PATHS.local.backups}/**`,
];

/**
 * Default L3 / session globs every install should protect.
 * Do not blanket `.cursor/context/**`: kit-owned templates and
 * `config.example.json` must remain installable (L0). Session state only.
 */
export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
  KIT_PATHS.contract.handoff,
  `${KIT_PATHS.contract.plans}/**`,
  `${KIT_PATHS.contract.memory}/**`,
  ...CONTEXT_SESSION_GLOBS,
];

/** Legacy blanket replaced by session globs in normalizeProtectedGlobs. */
export const LEGACY_CONTEXT_PROTECTED_GLOB = `${KIT_PATHS.contract.context}/**`;

/** Initial L1 pack ids (membership refined in f1-domain-packs). */
export const DOMAIN_PACK_IDS: readonly string[] = [
  "cybersec",
  "devops",
  "engineering-architecture",
  "clean-code",
  "project-management",
  "context-management",
  "quality",
];
