import { KIT_PATHS } from "../utils/kit-paths.js";
import type { AgentKitManifest, AgentKitManifestOverride } from "./types.js";
import { MANIFEST_RELATIVE_PATH, MANIFEST_SCHEMA_VERSION } from "./types.js";

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const KEBAB_ID = /^[a-z][a-z0-9-]*$/;

/**
 * The file is the problem, not the code: the message names each entry to change, and there is
 * no stack trace, because the CLI prints an uncaught error as it is.
 */
export class ManifestValidationError extends Error {
  declare readonly issues: string[];

  constructor(message: string, issues: string[]) {
    super([message, ...issues.map((issue) => `  - ${issue}`)].join("\n"));
    this.stack = this.message;
    // Not enumerable: the printed error shows the message only.
    Object.defineProperty(this, "name", { value: "ManifestValidationError" });
    Object.defineProperty(this, "issues", { value: issues });
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertStringArray(label: string, value: unknown, issues: string[]): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    issues.push(`${label} must be an array`);
    return undefined;
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item !== "string" || item.length === 0) {
      issues.push(`${label}[${i}] must be a non-empty string`);
      continue;
    }
    out.push(item);
  }
  return out;
}

function assertKebabIdArray(label: string, value: unknown, issues: string[]): string[] | undefined {
  const arr = assertStringArray(label, value, issues);
  if (!arr) return arr;
  for (let i = 0; i < arr.length; i++) {
    if (!KEBAB_ID.test(arr[i] ?? "")) {
      issues.push(`${label}[${i}] must match ${KEBAB_ID}`);
    }
  }
  return arr;
}

/**
 * The skill ids. Manifests of about 6.30 can hold `{ id, path, origin }` objects (dogfood
 * 2026-12-21). An object for a registry skill becomes its id. One for a skill of the project
 * leaves the list: `update` looks every id up in the registry, and the files stay as they are.
 */
function parseSkills(value: unknown, issues: string[], notes: string[]): string[] | undefined {
  if (!Array.isArray(value)) return assertKebabIdArray("skills", value, issues);
  const ids = value.flatMap((item: unknown) => {
    if (!isPlainObject(item) || typeof item.id !== "string") return [item];
    const own =
      item.origin === "project" ||
      (typeof item.path === "string" && item.path.includes(`${KIT_PATHS.kit.skillsDomain}/`));
    notes.push(
      own
        ? `skills: \`${item.id}\` is a skill of this project, not of the kit: \`update\` takes it off the list, and its files stay`
        : `skills: \`${item.id}\` is an object: \`update\` writes its id instead`,
    );
    return own ? [] : [item.id];
  });
  const parsed = assertKebabIdArray("skills", ids, issues);
  return parsed && [...new Set(parsed)];
}

function parseOverrides(value: unknown, issues: string[]): AgentKitManifestOverride[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    issues.push("overrides must be an array");
    return undefined;
  }
  const out: AgentKitManifestOverride[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (!isPlainObject(item)) {
      issues.push(`overrides[${i}] must be an object`);
      continue;
    }
    if (typeof item.path !== "string" || item.path.length === 0) {
      issues.push(`overrides[${i}].path must be a non-empty string`);
      continue;
    }
    const entry: AgentKitManifestOverride = { path: item.path };
    if (item.replaces !== undefined) {
      if (typeof item.replaces !== "string" || item.replaces.length === 0) {
        issues.push(`overrides[${i}].replaces must be a non-empty string`);
      } else {
        entry.replaces = item.replaces;
      }
    }
    if (item.note !== undefined) {
      if (typeof item.note !== "string") {
        issues.push(`overrides[${i}].note must be a string`);
      } else {
        entry.note = item.note;
      }
    }
    out.push(entry);
  }
  return out;
}

/**
 * Validate and normalize an unknown JSON value into AgentKitManifest.
 * Throws ManifestValidationError when required fields or types fail.
 * Unknown top-level fields (e.g. written by a newer CLI) are kept in
 * `unknownFields` so a save round-trips them, and reported through `warnings`,
 * so an older CLI still reads the file without deleting what it cannot parse.
 * `notes` gets one line per entry converted from an older form.
 */
export function parseAgentKitManifest(
  raw: unknown,
  warnings: string[] = [],
  notes: string[] = [],
): AgentKitManifest {
  const issues: string[] = [];
  if (!isPlainObject(raw)) {
    throw new ManifestValidationError("Manifest must be a JSON object", ["root must be object"]);
  }

  const { $schema: _schema, ...rest } = raw;
  void _schema;

  if (rest.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    issues.push(`schemaVersion must be ${MANIFEST_SCHEMA_VERSION}`);
  }
  if (typeof rest.version !== "string" || !SEMVER.test(rest.version)) {
    issues.push("version must be a semver string");
  }

  if (
    rest.profile !== undefined &&
    (typeof rest.profile !== "string" || rest.profile.length === 0)
  ) {
    issues.push("profile must be a non-empty string");
  }

  const packs = assertKebabIdArray("packs", rest.packs, issues);
  const skills = parseSkills(rest.skills, issues, notes);
  const harnesses = assertKebabIdArray("harnesses", rest.harnesses, issues);
  const protectedPaths = assertStringArray("protected", rest.protected, issues);
  const overrides = parseOverrides(rest.overrides, issues);

  let registry: AgentKitManifest["registry"];
  if (rest.registry !== undefined) {
    if (!isPlainObject(rest.registry)) {
      issues.push("registry must be an object");
    } else {
      registry = {};
      if (rest.registry.url !== undefined) {
        if (typeof rest.registry.url !== "string") {
          issues.push("registry.url must be a string");
        } else {
          registry.url = rest.registry.url;
        }
      }
      if (rest.registry.ref !== undefined) {
        if (typeof rest.registry.ref !== "string" || rest.registry.ref.length === 0) {
          issues.push("registry.ref must be a non-empty string");
        } else {
          registry.ref = rest.registry.ref;
        }
      }
    }
  }

  let personalization: AgentKitManifest["personalization"];
  if (rest.personalization !== undefined) {
    if (!isPlainObject(rest.personalization)) {
      issues.push("personalization must be an object");
    } else if (
      typeof rest.personalization.contractVersion !== "number" ||
      typeof rest.personalization.generatorVersion !== "string" ||
      rest.personalization.origin !== "repository-profile" ||
      typeof rest.personalization.resultPath !== "string"
    ) {
      issues.push("personalization must contain a valid origin and version contract");
    } else {
      personalization = {
        contractVersion: rest.personalization.contractVersion,
        generatorVersion: rest.personalization.generatorVersion,
        origin: "repository-profile",
        resultPath: rest.personalization.resultPath,
      };
    }
  }

  if (rest.installedAt !== undefined && typeof rest.installedAt !== "string") {
    issues.push("installedAt must be a string");
  }

  const allowed = new Set([
    "schemaVersion",
    "version",
    "profile",
    "packs",
    "skills",
    "harnesses",
    "protected",
    "overrides",
    "registry",
    "personalization",
    "installedAt",
  ]);
  const unknownFields: Record<string, unknown> = {};
  for (const key of Object.keys(rest)) {
    if (!allowed.has(key)) {
      warnings.push(`unknown field: ${key}`);
      unknownFields[key] = rest[key];
    }
  }

  if (issues.length > 0) {
    throw new ManifestValidationError(
      `${MANIFEST_RELATIVE_PATH} has ${issues.length} invalid entr${issues.length === 1 ? "y" : "ies"}. Correct the file and run the command again:`,
      issues,
    );
  }

  const manifest: AgentKitManifest = {
    schemaVersion: 1,
    version: rest.version as string,
  };
  if (typeof rest.profile === "string") manifest.profile = rest.profile;
  if (packs) manifest.packs = packs;
  if (skills) manifest.skills = skills;
  if (harnesses) manifest.harnesses = harnesses;
  if (protectedPaths) manifest.protected = protectedPaths;
  if (overrides) manifest.overrides = overrides;
  if (registry) manifest.registry = registry;
  if (personalization) manifest.personalization = personalization;
  if (typeof rest.installedAt === "string") manifest.installedAt = rest.installedAt;
  if (Object.keys(unknownFields).length > 0) manifest.unknownFields = unknownFields;
  return manifest;
}
