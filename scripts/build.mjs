// Build the self-contained CLI bundle. dist/cli.js imports only node: builtins. Project
// registration and skill commands read bundled Markdown.
import { chmodSync, readFileSync } from "node:fs";

import { build } from "vite";

const { coordinationKitInterface, version } = JSON.parse(readFileSync("package.json", "utf8"));
const COMMON = {
  configFile: false,
  define: {
    __CK_INTERFACE__: JSON.stringify(coordinationKitInterface),
    __CK_VERSION__: JSON.stringify(version),
  },
  logLevel: "warn",
  ssr: { noExternal: true, target: "node" },
};
const OUTPUT = {
  copyPublicDir: false,
  minify: false,
  outDir: "dist",
  reportCompressedSize: false,
  sourcemap: false,
  target: "node24",
};

for (const [entry, name] of [
  ["src/bin.ts", "cli.js"],
  // A process per Claude, Grok or Vibe session runs these, so they hold only what they need.
  ["src/connect.ts", "connect.js"],
  ["src/grok.ts", "grok.js"],
  ["src/vibe.ts", "vibe.js"],
]) {
  // eslint-disable-next-line no-await-in-loop -- the first build empties the folder
  await build({
    ...COMMON,
    build: {
      ...OUTPUT,
      emptyOutDir: name === "cli.js",
      rolldownOptions: {
        output: { codeSplitting: false, entryFileNames: name, format: "es" },
      },
      ssr: entry,
    },
  });
}
chmodSync("dist/cli.js", 0o755);
