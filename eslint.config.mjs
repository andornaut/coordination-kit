import { readdirSync } from "node:fs";

import js from "@eslint/js";
import { defineConfig } from "eslint/config";
// WORKAROUND: https://github.com/un-ts/eslint-plugin-import-x/issues/569
import { createNodeResolver } from "eslint-plugin-import-x/node-resolver";
import noCycle from "eslint-plugin-import-x/rules/no-cycle";
import globals from "globals";
import ts from "typescript-eslint";

import { plugins, sourceRules, toolingRules } from "./eslint.config.base.mjs";

const KIT_FILES = ["src/**/*.ts", "extensions/*.ts", "extensions/pi-roam/**/*.ts"];
const TEST_FILES = ["src/**/*.test.ts", "scripts/**/*.test.ts"];
// The shared fixtures register their cleanup with the test runner and never reach a bundle.
const TEST_HELPERS = [
  "src/adapters/claude/testFixture.ts",
  "src/core/testFixtures.ts",
  "src/core/testSetup.ts",
  "src/launch/testing/*.ts",
  "src/service/testService.ts",
];
const CYCLE_FILES = [
  "src/**/*.ts",
  "scripts/**/*.ts",
  "tests/**/*.ts",
  "extensions/*.ts",
  "extensions/pi-roam/**/*.ts",
];

const IMPORT_X = {
  plugins: { "import-x": { rules: { "no-cycle": noCycle } } },
  settings: {
    "import-x/extensions": [".ts"],
    "import-x/resolver-next": [createNodeResolver({ extensions: [".ts", ".js"] })],
  },
};

// The bundles load nothing from disk after startup: only node: builtins and the kit's own modules.
const OUTSIDE_NODE = {
  message: "src/ imports only node: builtins and its own modules by relative path.",
  regex: "^(?!node:|\\.{1,2}/)",
};

// The layers of src/, lowest first, each a list of top-level folders. "" is the modules directly
// in src/: the CLI entry points. A module imports only its own layer or a lower one, type-only
// imports and re-exports included; tests are exempt.
const LAYERS = [
  ["core"],
  ["service"],
  ["registry"],
  ["workfiles"],
  ["adapters"],
  ["launch"],
  ["store"],
  ["status", "work"],
  ["commands"],
  [""],
];

// Folders whose use of lower layers is narrower than their place allows.
const UNUSED_LAYERS = { launch: ["workfiles"] };

// Only commands/ uses launch/, and only through its entry. A folder of commands/ is also named launch,
// so the path that leaves commands/ depends on the depth of the file.
const LAUNCH_USERS = "commands";
const LAUNCH_ENTRY = "Import src/launch only from src/commands, and only its index.ts.";
const LAUNCH_FROM = [
  { files: ["src/commands/*.ts"], up: "\\.\\./" },
  { files: ["src/commands/*/*.ts"], up: "\\.\\./\\.\\./" },
];

const SRC_FOLDERS = entries("src", true);
const SRC_MODULES = entries("src", false).filter(
  (name) => name.endsWith(".ts") && !name.endsWith(".test.ts"),
);

const unplaced = SRC_FOLDERS.filter((folder) => !LAYERS.flat().includes(folder));
if (unplaced.length > 0) {
  throw new Error(`src/ folders in no layer: ${unplaced.join(", ")}`);
}

function entries(path, directories) {
  return readdirSync(new URL(path, import.meta.url), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() === directories)
    .map((entry) => entry.name);
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// An import names a folder only by its path, so the pattern matches only a relative path that
// climbs straight into a higher layer's folder (`../commands/x.ts`) or module (`../cli.ts`). A
// folder's own subfolders are never forbidden to it. A module of src/ itself starts at `./`.
function layerBoundary(folder, index) {
  const higher = [
    ...LAYERS.slice(index + 1).flat(),
    ...(UNUSED_LAYERS[folder] ?? []),
    ...(folder === "launch" || folder === LAUNCH_USERS ? [] : ["launch"]),
  ];
  const own = folder === "" ? [] : entries(`src/${folder}`, true);
  const folders = higher.filter((name) => name !== "" && !own.includes(name)).map(escapeRegex);
  const modules = higher.includes("") ? SRC_MODULES.map(escapeRegex) : [];
  const forbidden = [
    ...(folders.length > 0 ? [`(?:${folders.join("|")})(?:/|$)`] : []),
    ...(modules.length > 0 ? [`(?:${modules.join("|")})$`] : []),
  ];
  return {
    files: [folder === "" ? "src/*.ts" : `src/${folder}/**/*.ts`],
    forbid:
      forbidden.length === 0
        ? undefined
        : {
            message:
              `src/${folder}${folder === "" ? "" : "/"} may import only its own layer or a lower ` +
              `one. ${LAUNCH_ENTRY}`,
            regex: `^${folder === "" ? "\\./" : "(?:\\.\\./)+"}(?:${forbidden.join("|")})`,
          },
  };
}

// A later no-restricted-imports replaces an earlier one rather than adding to it, so the configs
// partition the non-test files of src/: one config per layer folder, listing OUTSIDE_NODE and the
// folder's layer boundary, and for commands/ one per depth, which adds the entry of launch/.
function boundaryConfigs() {
  const boundaries = LAYERS.flatMap((layer, index) =>
    layer.map((folder) => ({ folder, ...layerBoundary(folder, index) })),
  );
  return boundaries.flatMap(({ files, folder, forbid }) => {
    const config = (own, ...patterns) => ({
      files: own,
      ignores: [...TEST_FILES, ...TEST_HELPERS],
      rules: {
        "no-restricted-imports": [
          "error",
          { patterns: [OUTSIDE_NODE, ...(forbid === undefined ? [] : [forbid]), ...patterns] },
        ],
      },
    });
    return folder === LAUNCH_USERS
      ? LAUNCH_FROM.map(({ files: own, up }) =>
          config(own, { message: LAUNCH_ENTRY, regex: `^${up}launch/(?!index\\.ts$)` }),
        )
      : [config(files)];
  });
}

export default defineConfig(
  {
    ignores: [".claude/", "node_modules/", "dist/"],
  },
  js.configs.recommended,
  ts.configs.recommended,
  {
    languageOptions: {
      globals: { ...globals.node },
    },
  },
  {
    files: KIT_FILES,
    plugins,
    rules: {
      ...sourceRules,
      "no-restricted-syntax": ["error", "WithStatement", "ImportExpression"],
    },
  },
  ...boundaryConfigs(),
  // Reports print their fields in the order in which src/launch/ writes them.
  { files: ["src/launch/**/*.ts"], rules: { "sort-keys": "off" } },
  // These tests read the reports as a program reads their JSON.
  {
    files: ["src/launch/**/*.test.ts", "src/launch/testing/*.ts"],
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
  // No import cycles: a module in a cycle can run before what it imports has loaded. Type-only
  // imports are erased at build time, so they never form one. Under verbatimModuleSyntax an
  // import whose specifiers are all inline types still loads its module, so it must be written
  // as `import type`.
  {
    ...IMPORT_X,
    files: CYCLE_FILES,
    rules: {
      "import-x/no-cycle": "error",
      "@typescript-eslint/no-import-type-side-effects": "error",
    },
  },
  // The plugin's requests to one server are serial on purpose, and one loop owns its state.
  {
    files: ["extensions/pi-roam/**/*.ts"],
    rules: { "no-await-in-loop": "off", "require-atomic-updates": "off" },
  },
  // Tests and tooling: they verify or produce what ships rather than being it.
  {
    files: [...TEST_FILES, "*.ts", "*.js", "*.mjs", "scripts/**/*.mjs", "scripts/**/*.ts"],
    plugins,
    rules: toolingRules,
  },
);
