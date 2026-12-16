import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import { afterEach, expect, it } from "vitest";

import { main } from "../../cli.ts";
import { systemGit } from "../../core/git.ts";
import { makeFixture } from "../../core/testFixtures.ts";
import { SKILL_DIRECTORIES } from "../managedSkills.ts";
import { digest } from "./toolArchive.ts";

const SOURCE = "a".repeat(40);
const roots: string[] = [];
const git = systemGit({});
const projectRoot = resolve(import.meta.dirname, "../../..");
const scopes = Object.values(SKILL_DIRECTORIES);
const ck = "@andornaut/coordination-kit";
const dk = "@andornaut/delivery-kit";

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

function fixture() {
  const { base, root } = makeFixture();
  roots.push(base);
  writeFileSync(join(root, ".gitignore"), "/var/\n/node_modules/\n");
  const archives = join(base, "archives");
  mkdirSync(archives);
  return { archives, base, root };
}

function pack(
  { archives, base }: ReturnType<typeof fixture>,
  name: string,
  version: string,
  change = "",
  prefix = "package/",
) {
  const dir = join(base, `${name}-${version}`);
  const files = ["dist/cli.js", "package.json", "SOURCE_COMMIT"];
  mkdirSync(join(dir, "dist"), { recursive: true });
  const exports = name === "coordination-kit" ? { "./build/registry": "./dist/registry.js" } : {};
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ exports, name: `@andornaut/${name}`, type: "module", version }),
  );
  writeFileSync(join(dir, "SOURCE_COMMIT"), `${SOURCE}\n`);
  copyFileSync(join(projectRoot, "dist", "cli.js"), join(dir, "dist", "cli.js"));
  if (name === "coordination-kit") {
    writeFileSync(join(dir, "dist", "registry.js"), "export const loadLayout = () => 'fixture';\n");
    files.push("dist/registry.js");
    for (const skill of ["handoff", "lifecycle", "recovery", "status"]) {
      const file = `skills/coordination-${skill}/SKILL.md`;
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      const bytes = readFileSync(join(projectRoot, file), "utf8");
      writeFileSync(join(dir, file), bytes + (skill === "lifecycle" ? change : ""));
      files.push(file);
    }
  } else {
    const file = "adapters/coordination-kit.mjs";
    mkdirSync(dirname(join(dir, file)));
    writeFileSync(
      join(dir, file),
      'export { loadLayout } from "@andornaut/coordination-kit/build/registry";\n',
    );
    files.push(file);
  }
  const archive = `${name}-${version}.tgz`;
  execFileSync(
    "tar",
    ["--format=ustar", "-czf", join(archives, archive), `--transform=s|^|${prefix}|`, ...files],
    { cwd: dir },
  );
  return {
    archive,
    sha256: digest(readFileSync(join(archives, archive))),
    sourceCommit: SOURCE,
    version,
  };
}

function pins(root: string, packages: Record<string, ReturnType<typeof pack>>) {
  writeFileSync(join(root, "tool-pins.json"), JSON.stringify({ packages, schema: 1 }));
}

async function run(root: string, ...args: string[]) {
  let out = "";
  let err = "";
  const code = await main(
    { cwd: root, env: {}, err: (line) => (err += line), out: (line) => (out += line) },
    args,
  );
  return { code, err, json: out === "" ? null : (JSON.parse(out) as unknown) };
}

it("installs the pinned CLI into the external directory without an npm manifest", async () => {
  const app = fixture();
  const external = join(app.base, "external");
  const options = ["--external-root", external];
  expect(await run(app.root, "init", "--external", ...options)).toMatchObject({ code: 0 });
  pins(external, { [ck]: pack(app, "coordination-kit", "18.1.0") });
  expect(
    await run(app.root, "tools", "install", "--archives", app.archives, ...options),
  ).toMatchObject({
    code: 0,
    json: { installation: [{ changed: true }], skills: [] },
  });
  expect(readFileSync(join(external, "node_modules", ck, "SOURCE_COMMIT"), "utf8")).toBe(
    `${SOURCE}\n`,
  );
  for (const path of ["node_modules", "package.json", "package-lock.json", "tool-pins.json"]) {
    expect(existsSync(join(app.root, path))).toBe(false);
  }
  expect(existsSync(join(external, "package.json"))).toBe(false);
});

it("installs CK without npm, adds DK, verifies files, and safely repeats or rolls back", async () => {
  const app = fixture();
  const first = pack(app, "coordination-kit", "12.5.0");
  const next = pack(app, "coordination-kit", "12.5.1", "\nChanged.\n");
  const delivery = pack(app, "delivery-kit", "11.2.0");
  const install = () => run(app.root, "tools", "install", "--archives", app.archives);
  const root = join(app.root, "node_modules", ck);
  pins(app.root, { [ck]: first });
  expect(await install()).toMatchObject({
    code: 0,
    json: { installation: [{ changed: true }], skills: [] },
  });
  expect(existsSync(join(app.root, "package.json"))).toBe(false);
  pins(app.root, { [ck]: first, [dk]: delivery });
  expect(await install()).toMatchObject({
    code: 0,
    json: { installation: [{ changed: false }, { changed: true }] },
  });
  const adapter = join("node_modules", dk, "adapters", "coordination-kit.mjs");
  expect(
    execFileSync(
      process.execPath,
      ["--input-type=module", "-e", `console.log((await import('./${adapter}')).loadLayout());`],
      { cwd: app.root, encoding: "utf8" },
    ),
  ).toBe("fixture\n");
  const previous = readlinkSync(root);
  pins(app.root, { [ck]: next, [dk]: { ...delivery, sha256: "b".repeat(64) } });
  expect(await install()).toMatchObject({
    code: 1,
    err: expect.stringContaining("SHA-256 mismatch"),
  });
  expect(readlinkSync(root)).toBe(previous);
  pins(app.root, { [ck]: { ...next, sourceCommit: "b".repeat(40) } });
  expect(await install()).toMatchObject({ code: 1, err: expect.stringContaining("identity") });
  expect(readlinkSync(root)).toBe(previous);
  pins(app.root, { [ck]: next, [dk]: delivery });
  expect(await install()).toMatchObject({
    code: 0,
    json: { installation: [{ changed: true }, { changed: false }] },
  });
  pins(app.root, { [ck]: first, [dk]: delivery });
  expect(await install()).toMatchObject({
    code: 0,
    json: { installation: [{ changed: true }, { changed: false }] },
  });
  expect(readlinkSync(root)).toBe(previous);
  writeFileSync(join(root, "local-edit"), "Keep this file");
  expect(await install()).toMatchObject({ code: 1, err: expect.stringContaining("local-edit") });
  expect(readFileSync(join(root, "local-edit"), "utf8")).toBe("Keep this file");
});

it("refuses a pinned archive with a traversal path before creating an installation", async () => {
  const app = fixture();
  pins(app.root, { [ck]: pack(app, "coordination-kit", "12.5.0", "", "package/../") });
  expect(await run(app.root, "tools", "install", "--archives", app.archives)).toMatchObject({
    code: 1,
    err: expect.stringContaining("invalid npm archive path"),
  });
  expect(existsSync(join(app.root, "node_modules"))).toBe(false);
});

it("explains how to ignore node_modules before installing archives", async () => {
  const app = fixture();
  const path = join(app.root, ".gitignore");
  const original = "/var/\n";
  writeFileSync(path, original);
  pins(app.root, { [ck]: pack(app, "coordination-kit", "12.5.0") });
  expect(await run(app.root, "tools", "install", "--archives", app.archives)).toMatchObject({
    code: 1,
    err: expect.stringContaining("Add /node_modules/ to .gitignore and retry"),
  });
  expect(existsSync(join(app.root, "node_modules"))).toBe(false);
  expect(readFileSync(path, "utf8")).toBe(original);
});

it("leaves npm-owned paths and declarations untouched", async () => {
  const app = fixture();
  pins(app.root, { [ck]: pack(app, "coordination-kit", "12.5.0") });
  const install = () => run(app.root, "tools", "install", "--archives", app.archives);
  const root = join(app.root, "node_modules", ck);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), "{}\n");
  expect(await install()).toMatchObject({
    code: 1,
    err: expect.stringContaining("not archive-managed"),
  });
  expect(readFileSync(join(root, "package.json"), "utf8")).toBe("{}\n");
  rmSync(root, { recursive: true });
  writeFileSync(
    join(app.root, "package.json"),
    JSON.stringify({ devDependencies: { [ck]: "12.5.0" } }),
  );
  expect(await install()).toMatchObject({ code: 1, err: expect.stringContaining("npm-managed") });
  expect(existsSync(root)).toBe(false);
  expect(git(app.root, ["status", "--porcelain"])).toContain("?? tool-pins.json");
});

it("refreshes opted-in manifests from the selected archive and preserves local edits", async () => {
  const app = fixture();
  const first = pack(app, "coordination-kit", "12.5.0");
  const next = pack(app, "coordination-kit", "12.5.1", "\nNew work guidance.\n");
  const install = () => run(app.root, "tools", "install", "--archives", app.archives);
  expect((await run(app.root, "skills", "sync", "--harness", "claude")).code).toBe(0);
  const local = join(app.root, scopes[0]!, "skills", "app-skill", "SKILL.md");
  mkdirSync(dirname(local));
  writeFileSync(local, "App-owned.\n");
  pins(app.root, { [ck]: first });
  expect(await install()).toMatchObject({
    code: 0,
    json: { skills: [{ harness: "claude", status: "synced" }] },
  });
  const path = join(app.root, scopes[0]!, "skills", "coordination-lifecycle", "SKILL.md");
  const manifest = join(app.root, scopes[0]!, "skills", ".coordination-kit.json");
  pins(app.root, { [ck]: next });
  expect(await install()).toMatchObject({
    code: 0,
    json: {
      skills: [
        {
          skills: expect.arrayContaining([
            {
              action: "updated",
              path: expect.stringContaining("coordination-lifecycle"),
              sha256: expect.any(String),
              skill: "lifecycle",
            },
          ]),
        },
      ],
    },
  });
  expect(readFileSync(path, "utf8")).toContain("New work guidance.");
  const before = readFileSync(manifest);
  expect(await install()).toMatchObject({
    code: 0,
    json: { installation: [{ changed: false }], skills: [{ status: "synced" }] },
  });
  expect(readFileSync(manifest)).toEqual(before);
  writeFileSync(path, "Local edit.\n");
  expect(await install()).toMatchObject({
    code: 1,
    json: {
      skills: [
        {
          status: "conflict",
          conflicts: [{ path: relativeSkillPath(path, app.root), reason: "unmanaged-bytes" }],
        },
      ],
    },
  });
  expect(readFileSync(path, "utf8")).toBe("Local edit.\n");
  expect(readFileSync(manifest)).toEqual(before);
  expect(readFileSync(local, "utf8")).toBe("App-owned.\n");
});

function relativeSkillPath(path: string, root: string): string {
  return path.slice(root.length + 1);
}
