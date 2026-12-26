import { defineConfig } from "vitest/config";

export default defineConfig({
  define: {
    __CK_VERSION__: JSON.stringify("0.0.0-test"),
  },
  test: {
    environment: "node",
    maxWorkers: 4,
    projects: [
      {
        extends: true,
        test: {
          include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
          name: "unit",
          setupFiles: ["src/core/testSetup.ts"],
        },
      },
      {
        // Focused source-module contracts and black-box cases against the built dist/cli.js.
        extends: true,
        test: {
          hookTimeout: 120_000,
          include: ["tests/contract/cases/**/*.test.ts"],
          name: "contract",
          testTimeout: 600_000,
        },
      },
    ],
  },
});
