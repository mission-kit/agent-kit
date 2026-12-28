#!/usr/bin/env node
/**
 * Build registry/registry.json (schemaVersion 2) from skills under
 * registry/skills/{core,community}/ and packs under registry/packs/.
 * A skill `category` must be in the categories.md table; otherwise nothing is
 * written and the exit code is 1.
 *
 * Usage: node scripts/build-registry.mjs
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unquoteScalar } from "../dashboard/lib/plan-todos.mjs";
import { generateL0Artifacts } from "./emit-l0-artifacts.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The public registry has these two values (mission-kit/agent-kit#153) until the first sync that
 * replaces it. They warn, so the builder keeps working there.
 * Delete this list after that sync; a new entry loosens the check.
 */
const PENDING_CATEGORIES = { "json-data-config": "dados", "sql-postgres": "dados" };

/** First column of the categories.md table. */
async function readCategories() {
  const raw = await readFile(path.join(root, "categories.md"), "utf8");
  const rows = [...raw.matchAll(/^\|\s*([a-z][a-z0-9-]*)\s*\|/gm)].map((m) => m[1]);
  if (rows.length === 0) {
    console.error("categories.md has no category table, so skill categories cannot be checked.");
    process.exit(1);
  }
  return new Set(rows);
}

async function checkCategories(skills) {
  const categories = await readCategories();
  const unlisted = skills.filter((s) => s.category && !categories.has(s.category));
  const isPending = (s) => PENDING_CATEGORIES[s.id] === s.category;
  for (const s of unlisted.filter(isPending)) {
    console.warn(
      `Warning: ${s.path}/SKILL.md: "${s.category}" is not in categories.md; use "data" (mission-kit/agent-kit#153)`,
    );
  }
  const rejected = unlisted.filter((s) => !isPending(s));
  if (rejected.length === 0) return;
  console.error("Skill category not in the categories.md table:");
  for (const s of rejected) console.error(`  ${s.path}/SKILL.md: "${s.category}"`);
  console.error(`Use one of: ${[...categories].join(", ")}. Or add a row to categories.md.`);
  process.exit(1);
}

async function readSkillMeta(skillDir) {
  const skillMd = path.join(skillDir, "SKILL.md");
  const raw = await readFile(skillMd, "utf8");
  const fm = raw.match(/^---\n([\s\S]*?)\n---/);
  const get = (key) => {
    if (!fm) return "";
    const m = fm[1].match(new RegExp(`^${key}:\\s*(.*)$`, "m"));
    return m ? unquoteScalar(m[1]) : "";
  };
  const id = path.basename(skillDir);
  const meta = {
    id,
    title: get("name") || id,
    description: get("description") || "",
    path: path.relative(root, skillDir).split(path.sep).join("/"),
  };
  const version = get("version");
  const category = get("category");
  if (version) meta.version = version;
  if (category) meta.category = category;
  return meta;
}

async function listSkillTier(tier) {
  const dir = path.join(root, "registry", "skills", tier);
  const entries = await readdir(dir, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    out.push(await readSkillMeta(path.join(dir, e.name)));
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

async function listPacks() {
  const packsRoot = path.join(root, "registry", "packs");
  const entries = await readdir(packsRoot, { withFileTypes: true });
  const packs = [];
  const artifacts = [];

  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const packPath = path.join(packsRoot, e.name);
    const manifest = JSON.parse(await readFile(path.join(packPath, "pack.json"), "utf8"));
    packs.push({
      id: manifest.id,
      title: manifest.title,
      description: manifest.description,
      version: manifest.version,
      path: path.relative(root, packPath).split(path.sep).join("/"),
    });
    for (const m of manifest.members ?? []) {
      artifacts.push({
        kind: m.kind,
        id: m.id,
        path: m.source,
        pack: manifest.id,
        layer: "L1",
      });
    }
  }

  packs.sort((a, b) => a.id.localeCompare(b.id));
  artifacts.sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
  return { packs, artifacts };
}

/**
 * Only L1 artifacts are derived from pack manifests and L0 artifacts are
 * generated from `L0_ARTIFACTS` (see emit-l0-artifacts.mjs). L2 is curated by
 * hand (layers-spec), so it must survive a rebuild or it is silently lost.
 */
async function readCuratedL2Artifacts(outPath) {
  try {
    const existing = JSON.parse(await readFile(outPath, "utf8"));
    return (existing.artifacts ?? []).filter((a) => a.layer === "L2");
  } catch {
    return [];
  }
}

const core = await listSkillTier("core");
const community = await listSkillTier("community");
await checkCategories([...core, ...community]);
const { packs, artifacts } = await listPacks();
const outPath = path.join(root, "registry", "registry.json");
const l0Artifacts = generateL0Artifacts();
const l2Artifacts = await readCuratedL2Artifacts(outPath);

const index = {
  schemaVersion: 2,
  skills: { core, community },
  packs,
  artifacts: [...l0Artifacts, ...l2Artifacts, ...artifacts],
};

const allIds = [...core, ...community].map((s) => s.id);
const dupes = allIds.filter((id, i) => allIds.indexOf(id) !== i);
if (dupes.length > 0) {
  console.error(`Duplicate skill ids across tiers: ${[...new Set(dupes)].join(", ")}`);
  process.exit(1);
}

await writeFile(outPath, `${JSON.stringify(index, null, 2)}\n`, "utf8");
console.log(
  `Wrote ${outPath} (skills: ${core.length + community.length}, packs: ${packs.length}, artifacts: ${index.artifacts.length})`,
);
