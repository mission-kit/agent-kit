#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const pkgPath = require.resolve("@dadado/agent-kit-cli/package.json");
const pkg = require(pkgPath);
const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin["agent-kit"];
const entry = path.join(path.dirname(pkgPath), rel);

const result = spawnSync(process.execPath, [entry, ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(result.status ?? 1);
