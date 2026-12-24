import { defineConfig } from "tsup";

export default defineConfig({
  // Second line of dist/index.js: how the hook resolver knows that a binary named
  // `missionkit` is this CLI (src/lifecycle/kit-bin.ts, resolve-agent-kit.sh).
  banner: { js: "// @dadado/agent-kit-cli" },
});
