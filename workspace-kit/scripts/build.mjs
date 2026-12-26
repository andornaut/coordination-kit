// Build the self-contained CLI bundle, dist/cli.js.
import { chmodSync } from "node:fs";

import { build } from "vite";

await build({
  build: {
    copyPublicDir: false,
    emptyOutDir: true,
    minify: false,
    outDir: "dist",
    reportCompressedSize: false,
    rolldownOptions: {
      output: { codeSplitting: false, entryFileNames: "cli.js", format: "es" },
    },
    sourcemap: false,
    ssr: "src/bin.ts",
    target: "node24",
  },
  configFile: false,
  logLevel: "warn",
  ssr: { noExternal: true, target: "node" },
});
chmodSync("dist/cli.js", 0o755);
