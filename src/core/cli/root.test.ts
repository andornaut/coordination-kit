import {
  chmodSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { expect, it, onTestFinished, vi } from "vitest";

import {
  CheckoutAmbiguous,
  rememberWorkspace,
  unreadableRecords,
} from "../configuration/findWorkspace.ts";
import * as owner from "../configuration/owner.ts";
import { scratchDirectory } from "../testFixtures.ts";
import { currentWorkspace } from "./root.ts";

/** The folder of two workspaces and of the checkout `mono`, and what each workspace has. */
function setup() {
  vi.stubEnv("XDG_STATE_HOME", scratchDirectory("user-state-"));
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const dir = realpathSync(scratchDirectory("ck-root-"));
  const mono = join(dir, "mono");
  mkdirSync(join(mono, ".git"), { recursive: true });
  mkdirSync(join(mono, "projects/ada"), { recursive: true });
  /** The recorded workspace NAME with the projects at `paths`. */
  const workspace = (name: string, ...paths: string[]) => {
    const root = join(dir, name);
    mkdirSync(root, { recursive: true });
    const projects = Object.fromEntries(paths.map((path, index) => [`project${index}`, { path }]));
    writeFileSync(join(root, "coordination-kit.json"), JSON.stringify({ projects, schema: 4 }));
    rememberWorkspace(root);
    return root;
  };
  return { dir, mono, workspace };
}

const rootOf = (cwd: string) => currentWorkspace({ cwd, env: {} }, undefined).root;

it("finds the workspace that lists the checkout, also by a project below its top or a link", () => {
  const { dir, mono, workspace } = setup();
  workspace("other", ".", "../gone");
  expect(rootOf(mono)).toBeNull();
  const root = workspace("root", ".", "../mono/projects/ada");
  expect(rootOf(mono)).toBe(root);
  expect(rootOf(join(mono, "projects"))).toBe(root);
  symlinkSync(mono, join(dir, "alias"));
  workspace("root", "../alias");
  expect(rootOf(join(dir, "alias/projects"))).toBe(root);
  // A repository of its own inside the checkout is another one, below the same workspace.
  mkdirSync(join(mono, "nested/.git"), { recursive: true });
  expect(rootOf(join(mono, "nested"))).toBe(root);
  workspace("root", "../mono/nested");
  expect(rootOf(mono)).toBeNull();
});

it("refuses a checkout of several workspaces, and names them", () => {
  const { mono, workspace } = setup();
  const roots = [workspace("one", "../mono"), workspace("two", "../mono/projects/ada")];
  expect(() => rootOf(mono)).toThrow(CheckoutAmbiguous);
  expect(() => rootOf(mono)).toThrow(roots.join(", "));
});

it("finds a workspace beside known ones that are gone or cannot be read", () => {
  const { dir, mono, workspace } = setup();
  rmSync(workspace("gone", "../mono"), { recursive: true });
  writeFileSync(join(workspace("broken", "../mono"), "coordination-kit.json"), "{");
  symlinkSync(join(dir, "nowhere"), join(dir, "dangling"));
  workspace("odd", "../dangling/project");
  expect(rootOf(mono)).toBeNull();
  const root = workspace("root", "../dangling/project", "../mono");
  expect(rootOf(mono)).toBe(root);
});

it("takes no workspace from a record of another user, or to a folder of one", () => {
  const { mono, workspace } = setup();
  const root = workspace("root", "../mono");
  const records = join(process.env.XDG_STATE_HOME!, "coordination-kit/workspaces");
  const [name] = readdirSync(records);
  const { foreignPath } = owner;
  for (const theirs of [join(records, name!), root]) {
    const spy = vi
      .spyOn(owner, "foreignPath")
      .mockImplementation((folder, ...names) =>
        [folder, ...names.map((each) => join(folder, each))].includes(theirs)
          ? theirs
          : foreignPath(folder, ...names),
      );
    const part = vi
      .spyOn(owner, "foreignPart")
      .mockImplementation((folder) => (folder === theirs ? theirs : null));
    expect(rootOf(mono)).toBeNull();
    expect(unreadableRecords()).toEqual([join(records, name!)]);
    spy.mockRestore();
    part.mockRestore();
  }
  expect(rootOf(mono)).toBe(root);
});

it("refuses a dangling working-directory symlink or parent", () => {
  const { dir } = setup();
  const cwd = join(dir, "cwd");
  symlinkSync(join(dir, "target"), cwd);
  const parent = join(dir, "parent");
  symlinkSync(join(dir, "parent-target"), parent);
  for (const folder of [cwd, join(parent, "child")]) {
    expect(() => rootOf(folder)).toThrow("ENOENT");
  }
});

it.skipIf(process.getuid?.() === 0)("propagates a failed working-directory lookup", () => {
  const { dir } = setup();
  const parent = join(dir, "private");
  const cwd = join(parent, "cwd");
  mkdirSync(cwd, { recursive: true });
  chmodSync(parent, 0);
  try {
    expect(() => rootOf(cwd)).toThrow(/EACCES|EPERM/u);
  } finally {
    chmodSync(parent, 0o700);
  }
});

it("returns a confirmed missing working directory", () => {
  const cwd = join(setup().dir, "missing", "child");
  expect(currentWorkspace({ cwd, env: {} }, undefined)).toEqual({ folder: cwd, root: null });
});
