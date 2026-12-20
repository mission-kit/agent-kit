import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // Private temp root for the run; fails the run on leftover temp dirs.
    globalSetup: ["./src/test-support/vitest-global-setup.ts"],
    // Scratch machine install registry for every test file (never the real one).
    setupFiles: ["./src/test-support/vitest-setup.ts"],
  },
});
