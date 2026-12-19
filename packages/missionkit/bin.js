#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const pkgPath = require.resolve("@dadado/agent-kit-cli/package.json");
const pkg = require(pkgPath);
const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin["agent-kit"];
const entry = path.join(path.dirname(pkgPath), rel);

// MISSIONKIT_INVOKED_AS tells the CLI it was started as `missionkit`, so its usage
// and hints name this binary. The CLI reads it once at startup and removes it from
// its environment, so its own child processes do not inherit it.
const result = spawnSync(process.execPath, [entry, ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, MISSIONKIT_INVOKED_AS: "missionkit" },
});
process.exit(result.status ?? 1);
