/**
 * A registry with the real file set and stand-in contents, for tests about where files land.
 * Each file's content names its own source, so an installed copy shows where it came from and
 * an edit to a real command, rule or skill changes nothing in such a test.
 */
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PackMember } from "../registry/install.js";
import { makeTempDir } from "./temp-dir.js";

/** One member of each kind and each target rule in `registry/install.ts`. */
const PACK_MEMBERS: PackMember[] = [
  { kind: "rule", id: "fixture-rule", source: "registry/packs/devops/rules/fixture-rule.mdc" },
  { kind: "agent", id: "fixture-agent", source: "registry/packs/devops/agents/fixture-agent.md" },
  {
    kind: "command",
    id: "fixture-command",
    source: "registry/packs/devops/commands/fixture-command.md",
  },
  { kind: "hook", id: "fixture-hook", source: "registry/packs/devops/hooks/fixture-hook.sh" },
  { kind: "skill", id: "fixture-core", source: "registry/skills/core/fixture-core" },
  { kind: "skill", id: "fixture-community", source: "registry/skills/quality/fixture-community" },
  { kind: "template", id: "fixture-ci", source: "registry/packs/devops/templates/fixture-ci.yml" },
  {
    kind: "template",
    id: "fixture-context",
    source: "registry/packs/context-management/templates/fixture-context.md",
  },
];

export const FIXTURE_PACK_ID = "devops";

/** Every file below `root` except `.git/`, POSIX and sorted. */
export async function listTree(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => !e.isDirectory())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
    .filter((rel) => !rel.startsWith(".git/"))
    .sort();
}

/** Stand-in content of one registry file. */
export function fixtureContent(source: string): string {
  if (source.endsWith(".json")) return `${JSON.stringify({ fixture: source })}\n`;
  if (/\.mdc?$/.test(source)) {
    return `---\ndescription: Fixture ${path.posix.basename(source)}\n---\n\nfixture ${source}\n`;
  }
  return `# fixture ${source}\n`;
}

/** Write the registry for `l0Sources` plus the pack; returns its root and every source path. */
export async function makeFixtureRegistry(
  l0Sources: readonly string[],
): Promise<{ root: string; sources: string[] }> {
  const root = await makeTempDir("ak-fixture-registry-");
  const memberFiles = PACK_MEMBERS.flatMap((m) =>
    m.kind === "skill" ? [`${m.source}/SKILL.md`, `${m.source}/reference.md`] : [m.source],
  );
  const sources = [...new Set([...l0Sources, ...memberFiles])];
  const write = async (rel: string, content: string) => {
    const file = path.join(root, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, { mode: rel.endsWith(".sh") ? 0o755 : 0o644 });
  };
  for (const source of sources) await write(source, fixtureContent(source));
  const packPath = `registry/packs/${FIXTURE_PACK_ID}`;
  const pack = {
    id: FIXTURE_PACK_ID,
    title: "Fixture",
    description: "Fixture",
    version: "0.0.0",
  };
  await write(
    `${packPath}/pack.json`,
    JSON.stringify({ schemaVersion: 1, ...pack, members: PACK_MEMBERS }),
  );
  await write(
    "registry/registry.json",
    JSON.stringify({
      schemaVersion: 2,
      skills: { core: [], community: [] },
      packs: [{ ...pack, path: packPath }],
      artifacts: [],
    }),
  );
  return { root, sources };
}
