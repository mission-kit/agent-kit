// Builds the deployable folder: one bundled file with the dependencies and the data inside.
//
// Usage: node scripts/build-bundle.mjs [--out <dir>]   (after `pnpm run data`)
//
// Output layout, the same entry path the Node.js host already starts:
//   package.json   no dependencies, "start": "node src/node.mjs"
//   src/node.mjs   bundled server
//   server.json    registry entry
//   README.md, LICENSE
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const flag = process.argv.indexOf("--out");
const out = resolve(flag === -1 ? join(ROOT, "dist", "deploy") : process.argv[flag + 1]);

if (!existsSync(join(ROOT, "src", "data.json"))) {
  throw new Error("src/data.json is missing. Run `pnpm run data` first.");
}

const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const data = JSON.parse(readFileSync(join(ROOT, "src", "data.json"), "utf8"));
if (data.version !== manifest.version) {
  throw new Error(`data.json is ${data.version}, package.json is ${manifest.version}`);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "src"), { recursive: true });

await build({
  entryPoints: [join(ROOT, "src", "node.mjs")],
  outfile: join(out, "src", "node.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  legalComments: "none",
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module';const require = __createRequire(import.meta.url);",
  },
});

const deployed = {
  name: manifest.name,
  version: manifest.version,
  description: manifest.description,
  private: true,
  type: "module",
  main: "src/node.mjs",
  scripts: { start: "node src/node.mjs" },
  engines: manifest.engines,
  license: manifest.license,
};
writeFileSync(join(out, "package.json"), `${JSON.stringify(deployed, null, 2)}\n`);
for (const file of ["server.json", "README.md"]) copyFileSync(join(ROOT, file), join(out, file));
const license = join(ROOT, "..", "LICENSE");
if (existsSync(license)) copyFileSync(license, join(out, "LICENSE"));

console.log(`bundle ${manifest.version} -> ${out}`);
