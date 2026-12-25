import { KIT_SOURCE_PATHS as KIT, KIT_SOURCE_DIR } from "../dashboard/lib/kit-paths.mjs";
import { L0_ARTIFACTS } from "../packages/cli/src/lifecycle/l0";

function deriveKind(source: string): string {
  if (source.includes(`${KIT.commands}/`)) return "command";
  if (source.includes(`${KIT.skills}/`)) return "skill";
  if (source.includes(`${KIT.rules}/`)) return "rule";
  if (source.includes("registry/rules/")) return "rule";
  if (source === KIT.hooksConfig) return "hook";
  if (source.includes(`${KIT.hooks}/`)) return "hook";
  if (source.startsWith("git-hooks/")) return "hook";
  if (source.includes(`${KIT_SOURCE_DIR}/context/`)) return "template";
  if (source.includes(`${KIT.scripts}/`)) return "script";
  if (source.includes("autogit/")) return "documentation";
  return "other";
}

// Curated id overrides, keyed by exact `source`. These exist either because
// raw basename derivation collides/misfires (e.g. an internal dot in the
// basename, or a hand-picked disambiguation suffix) and must be preserved
// verbatim rather than re-derived on every generation.
const ID_OVERRIDES: Record<string, string> = {
  [`${KIT.skillsCore}/hitl-gates/SKILL.md`]: "hitl-gates",
  [`${KIT.skillsCore}/hitl-gates/procedures.md`]: "hitl-gates-procedures",
  [`${KIT.skillsCore}/qa/SKILL.md`]: "qa-skill",
  [`${KIT.skillsCore}/forge-roadmap-sync/SKILL.md`]: "forge-roadmap-sync",
  [KIT.hooksConfig]: "hooks.json",
  [KIT.configExample]: "config-example",
  [`${KIT.scripts}/plan-external-review.sh`]: "plan-external-review-launcher",
  [`${KIT.scripts}/run-plan-all-consolidate.sh`]: "run-plan-all-consolidate-launcher",
  "autogit/gitupdate.md": "git-workflow-spine",
};

function deriveId(source: string): string {
  const override = ID_OVERRIDES[source];
  if (override) return override;
  const basename = source.split("/").pop() || source;
  const dotIdx = basename.lastIndexOf(".");
  return dotIdx > 0 ? basename.slice(0, dotIdx) : basename;
}

const artifacts = L0_ARTIFACTS.map((a) => ({
  kind: deriveKind(a.source),
  id: deriveId(a.source),
  path: a.source,
  layer: "L0",
}));

console.log(JSON.stringify(artifacts));
