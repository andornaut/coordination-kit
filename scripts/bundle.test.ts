// Static checks on the bundles built before the unit suite, and the packed file list.
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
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
    // Not in this checkout: as a workspace it hands the command to its own copy of the kit.
    const outside = { cwd: tmpdir(), encoding: "utf8" } as const;
    expect(execFileSync(cli, ["--version"], outside)).toBe(`${version}\n`);
    const run = spawnSync(cli, ["check", "--bogus"], outside);
    expect([run.status, run.stderr]).toEqual([
      2,
      "coordination-kit: unknown option --bogus\nHint: run coordination-kit check --help\n",
    ]);
  });

  it("hands over to the copy that the root pins, from --workspace, the variable or the folder", () => {
    const base = mkdtempSync(join(tmpdir(), "ck-pinned-"));
    try {
      const workspace = join(base, "workspace");
      const pinned = join(workspace, "node_modules/@andornaut/coordination-kit");
      mkdirSync(join(pinned, "dist"), { recursive: true });
      writeFileSync(join(pinned, "package.json"), '{"type":"module"}');
      writeFileSync(
        join(pinned, "dist/cli.js"),
        'console.log("pinned", ...process.argv.slice(2)); process.exitCode = 3;\n',
      );
      const cli = join(root, "dist/cli.js");
      const run = (cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) => {
        const { status, stdout } = spawnSync(process.execPath, [cli, ...args], {
          cwd,
          encoding: "utf8",
          env: { PATH: process.env.PATH, XDG_STATE_HOME: join(base, "state"), ...env },
        });
        return [status, stdout];
      };
      // A folder that is no workspace supplies no code, unless it is named.
      expect(run(workspace, ["status"])[1]).not.toContain("pinned");
      const config = join(workspace, "coordination-kit.json");
      writeFileSync(config, '{"projects":{"project":{"path":"../project"}},"schema":4}');
      expect(run(workspace, ["status"])).toEqual([3, "pinned status\n"]);
      expect(run(base, ["status", "--workspace", "workspace"])).toEqual([
        3,
        "pinned status --workspace workspace\n",
      ]);
      expect(run(base, ["status"], { COORDINATION_KIT_WORKSPACE: workspace })).toEqual([
        3,
        "pinned status\n",
      ]);
      // A project's checkout has the copy of the known workspace that lists it.
      const project = join(base, "project");
      mkdirSync(join(project, ".git"), { recursive: true });
      expect(run(project, ["status"])[1]).not.toContain("pinned");
      const records = join(base, "state/coordination-kit/workspaces");
      mkdirSync(records, { recursive: true });
      writeFileSync(join(records, "workspace"), `${workspace}\n`);
      expect(run(project, ["status"])).toEqual([3, "pinned status\n"]);
      writeFileSync(join(pinned, "package.json"), '{"type":"module","version":"0.1.0"}');
      expect(run(workspace, ["status"])).toEqual([3, "pinned status\n"]);
      // An upgrade reads the setup text of the new release, also where an older one is installed.
      const [status, setup] = run(workspace, ["instructions", "show", "setup"]);
      const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
        version: string;
      };
      expect([status, setup]).toEqual([
        0,
        expect.stringContaining(`@andornaut/coordination-kit@${version} init\n`),
      ]);
      expect(run(workspace, ["instructions", "show", "use"])[1]).toContain("pinned");
    } finally {
      rmSync(base, { force: true, recursive: true });
    }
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

describe("dist/grok.js", () => {
  it("runs as a program", () => {
    const args = [join(root, "dist/grok.js"), "config", '{"model":"m"}'];
    const env = { PATH: process.env.PATH };
    expect(JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8", env }))).toEqual({
      models: { default: "m" },
    });
  });
});

describe("packed package", () => {
  it("contains exactly the bundles, the files Pi loads and metadata", () => {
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
    expect(dist).toEqual(["dist/cli.js", "dist/connect.js", "dist/grok.js", "dist/vibe.js"]);
    expect(readdirSync(join(root, "dist")).sort()).toEqual([
      "cli.js",
      "connect.js",
      "grok.js",
      "vibe.js",
    ]);
  });
});
