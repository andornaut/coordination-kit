import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import { createNodeResolver } from "eslint-plugin-import-x/node-resolver";
import noCycle from "eslint-plugin-import-x/rules/no-cycle";
import globals from "globals";
// WORKAROUND: typescript-eslint needs the TypeScript 6 API, which TypeScript 7 does not ship
// (https://github.com/typescript-eslint/typescript-eslint/issues/10940). `typescript` aliases
// @typescript/typescript6 for it, and the type checks run tsc from the `typescript-7` alias.
import ts from "typescript-eslint";

import { plugins, sourceRules, toolingRules } from "./eslint.config.base.mjs";

const KIT_FILES = ["src/**/*.ts"];
const MODULE_FILES = [...KIT_FILES, "scripts/**/*.{ts,mts,mjs}"];
const TEST_FILES = ["src/**/*.test.ts", "scripts/**/*.test.ts"];
const SUPPORT_FOLDER = "testing";

// Production imports only Node builtins and local Workspace Kit modules.
const OUTSIDE_NODE = {
  message: "Workspace Kit source imports only Node builtins and its own relative modules.",
  regex: `^(?!node:|\\.{1,2}/)`,
};
// Workspace Kit runs the installed Coordination Kit and Delivery Kit CLIs as child processes and
// never imports either package.
const NO_KITS = {
  message: "Workspace Kit runs the other kits' CLIs and never imports them.",
  regex: "^@andornaut/(?:coordination|delivery)-kit(?:/|$)",
};

const SRC_SYNTAX = ["WithStatement", "ImportExpression"];

export default defineConfig(
  {
    ignores: [".claude/", "node_modules/", "dist/"],
  },
  js.configs.recommended,
  ts.configs.recommended,
  // `import { type A }` still loads its module at runtime under verbatimModuleSyntax, while
  // import-x/no-cycle skips it as type-only. `import type` keeps every runtime import visible.
  {
    files: ["**/*.ts", "**/*.mts"],
    rules: { "@typescript-eslint/no-import-type-side-effects": "error" },
  },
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
      "no-restricted-syntax": ["error", ...SRC_SYNTAX],
      // Object literal order is the field order of the printed JSON reports.
      "sort-keys": "off",
    },
  },
  {
    files: ["**/*.ts", "**/*.mts", "**/*.js", "**/*.mjs"],
    rules: { "no-restricted-imports": ["error", { patterns: [NO_KITS] }] },
  },
  {
    files: KIT_FILES,
    ignores: [...TEST_FILES, `src/${SUPPORT_FOLDER}/**/*.ts`],
    rules: {
      "no-restricted-imports": ["error", { patterns: [NO_KITS, OUTSIDE_NODE] }],
    },
  },
  // No runtime import cycles: a module in a cycle can run before what it imports has loaded.
  {
    files: MODULE_FILES,
    plugins: { "import-x": { rules: { "no-cycle": noCycle } } },
    rules: { "import-x/no-cycle": "error" },
    settings: {
      "import-x/extensions": [".ts", ".mts", ".mjs"],
      "import-x/resolver-next": [
        createNodeResolver({ extensions: [".ts", ".mts", ".mjs", ".js"] }),
      ],
    },
  },
  // Tests and tooling: they verify or produce what ships rather than being it.
  {
    files: [...TEST_FILES, `src/${SUPPORT_FOLDER}/**/*.ts`, "*.ts", "*.js", "*.mjs", "scripts/**"],
    plugins,
    rules: toolingRules,
  },
  // Tests read parsed JSON reports field by field.
  {
    files: TEST_FILES,
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
);
