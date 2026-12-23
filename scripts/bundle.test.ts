// Static checks on the bundles built before the unit suite, and the packed file list.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

import { packagedDocs } from "./docs-check.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const METADATA = ["LICENSE", "SOURCE_COMMIT", "package.json", ...packagedDocs(root)];
/** The extension and plugin files Pi and Pi Roam load. */
const LOADED = (
  JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { files: string[] }
).files.filter((path) => path.startsWith("extensions/"));

beforeAll(() => {
  if (!existsSync(join(root, "dist/cli.js"))) {
    throw new Error("dist/cli.js is missing; run npm run build before running units");
  }
});

describe("dist/cli.js", () => {
  it("is an executable Node script that reports the package version", () => {
    const cli = join(root, "dist/cli.js");
    expect(readFileSync(cli, "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
    const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      version: string;
    };
    expect(execFileSync(cli, ["--version"], { encoding: "utf8" })).toBe(`${version}\n`);
    const run = spawnSync(cli, ["check", "--bogus"], { encoding: "utf8" });
    expect([run.status, run.stderr]).toEqual([
      2,
      "coordination-kit: unknown option --bogus\nHint: run coordination-kit check --help\n",
    ]);
  });

  it("imports only node: builtins", () => {
    const specifiers = [
      ...readFileSync(join(root, "dist/cli.js"), "utf8").matchAll(
        /^(?:import|export)\b[^;]*?from\s*"([^"]+)"/gms,
      ),
    ].map((match) => match[1]);
    expect(specifiers.filter((name) => !name?.startsWith("node:"))).toEqual([]);
  });
});

describe("packed package", () => {
  it("contains exactly the CLI bundle, the files Pi loads and metadata", () => {
    const [pack] = JSON.parse(
      execFileSync("npm", ["pack", "--dry-run", "--json", "--offline", "--ignore-scripts"], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    ) as [{ files: { path: string }[] }];
    const files = pack.files.map((file) => file.path).sort();
    const dist = files.filter((path) => path.startsWith("dist/"));
    expect(
      files.filter(
        (path) => !path.startsWith("dist/") && !METADATA.includes(path) && !LOADED.includes(path),
      ),
    ).toEqual([]);
    expect(LOADED.filter((path) => !files.includes(path))).toEqual([]);
    // Every file of the extension and the plugin is packaged, so none of their imports is missing.
    const sources = readdirSync(join(root, "extensions"), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1));
    expect(sources.filter((path) => !LOADED.includes(path))).toEqual([]);
    expect(METADATA.filter((path) => path.startsWith("docs/") && !files.includes(path))).toEqual(
      [],
    );
    expect(files.filter((path) => path.startsWith("docs/work/"))).toEqual([]);
    expect(dist).toEqual(["dist/cli.js"]);
    expect(readdirSync(join(root, "dist"))).toEqual(["cli.js"]);
  });
});
