// Bundles the public skills and packs into src/data.json.
//
// Usage: node scripts/build-data.mjs [--root <tree>] [--out <file>]
//
// The tree is a checkout of the public repository (mission-kit/agent-kit): it has
// `skills/`, `registry/registry.json` and `registry/packs/`. The default is the
// repository this folder sits in, which is that tree in the public repo. The
// private factory tree has no `skills/` folder and a registry that is not the
// public one, so the script refuses it instead of bundling other content.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Largest SKILL.md the server returns from get_skill. */
export const MAX_SKILL_BYTES = 40 * 1024;

const INSTALL = "npx missionkit@latest";

function frontmatterValue(text, key) {
  const match = new RegExp(`^${key}:\\s*(.+)$`, "m").exec(text);
  return match ? match[1].trim().replace(/^"(.*)"$/, "$1") : "";
}

export function buildData(root) {
  const read = (path) => readFileSync(join(root, path), "utf8");
  const need = (path) => {
    if (!existsSync(join(root, path))) {
      throw new Error(
        `${path} not found under ${root}. Pass --root <checkout of mission-kit/agent-kit>.`,
      );
    }
  };
  for (const path of [
    "package.json",
    "skills",
    "registry/registry.json",
    "registry/packs/index.json",
  ]) {
    need(path);
  }

  const version = JSON.parse(read("package.json")).version;
  const registry = JSON.parse(read("registry/registry.json"));
  const skills = [];

  for (const [tier, entries] of Object.entries(registry.skills)) {
    for (const entry of entries) {
      const file = join(entry.path, "SKILL.md");
      need(file);
      skills.push({
        id: entry.id,
        title: entry.title,
        description: entry.description,
        tier,
        category: entry.category,
        install: `${INSTALL} add ${entry.id}`,
        content: read(file),
      });
    }
  }

  for (const id of readdirSync(join(root, "skills")).sort()) {
    if (skills.some((skill) => skill.id === id)) continue;
    const file = join("skills", id, "SKILL.md");
    need(file);
    const content = read(file);
    skills.push({
      id,
      title: id,
      description: frontmatterValue(content, "description"),
      tier: "kit",
      category: "core",
      install: `${INSTALL} install`,
      content,
    });
  }

  for (const skill of skills) {
    const bytes = Buffer.byteLength(skill.content);
    if (bytes > MAX_SKILL_BYTES) {
      throw new Error(`skill ${skill.id} is ${bytes} bytes, over the ${MAX_SKILL_BYTES} limit`);
    }
    if (!skill.description) throw new Error(`skill ${skill.id} has no description`);
  }

  const packs = JSON.parse(read("registry/packs/index.json")).packs.map((entry) => {
    const manifest = JSON.parse(read(join(entry.path, "pack.json")));
    return {
      id: manifest.id,
      title: manifest.title,
      description: manifest.description,
      members: manifest.members.map((member) => `${member.kind}:${member.id}`),
      install: `${INSTALL} install --pack ${manifest.id}`,
    };
  });

  return { version, skills, packs };
}

function argument(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(argument("--root", join(HERE, "..", "..")));
  const out = resolve(argument("--out", join(HERE, "..", "src", "data.json")));
  const data = buildData(root);
  writeFileSync(out, `${JSON.stringify(data)}\n`);
  console.log(
    `${data.skills.length} skills, ${data.packs.length} packs, kit ${data.version} -> ${out}`,
  );
}
