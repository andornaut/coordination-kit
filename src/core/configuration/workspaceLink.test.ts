import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { currentWorkspace } from "../cli/root.ts";
import {
  linkedWorkspace,
  linkFile,
  workspaceOf,
  WorkspaceUnknown,
  writeLink,
} from "./workspaceLink.ts";

/** The checkouts `root` and `mono`, with the projects at `paths` in the configuration of `root`. */
function setup(...paths: string[]) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ck-link-")));
  onTestFinished(() => rmSync(dir, { recursive: true }));
  const [root, mono] = [join(dir, "root"), join(dir, "mono")];
  for (const path of [root, mono]) {
    mkdirSync(join(path, ".git"), { recursive: true });
  }
  mkdirSync(join(mono, "projects/ada"), { recursive: true });
  const projects = Object.fromEntries(paths.map((path, index) => [`project${index}`, { path }]));
  writeFileSync(join(root, "coordination-kit.json"), JSON.stringify({ projects, schema: 4 }));
  return { dir, mono, root };
}

function failure(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the workspace read to fail");
}

function symlinkLink(checkout: string, target: string): void {
  mkdirSync(join(checkout, ".coordination-kit"), { recursive: true });
  symlinkSync(target, linkFile(checkout));
}

it("finds the workspace of a checkout by its link, also for a project below its top", () => {
  const { mono, root } = setup(".", "../mono/projects/ada");
  expect(workspaceOf(root)).toBe(root);
  expect(workspaceOf(mono)).toBeNull();
  writeLink(mono, root);
  expect(workspaceOf(mono)).toBe(root);
});

it("does not count a link to a workspace that does not list the checkout", () => {
  const { dir, mono, root } = setup(".", "../mono/nested", "../gone");
  // A repository of its own inside the checkout is another one.
  mkdirSync(join(dir, "mono/nested/.git"), { recursive: true });
  writeLink(mono, root);
  expect(linkedWorkspace(mono)).toBe(root);
  expect(workspaceOf(mono)).toBeNull();
});

it("does not know the workspace while it or the link cannot be read, without echoing paths", () => {
  const { dir, mono, root } = setup("../mono");
  const markedMono = join(dir, "DO_NOT_PRINT-mono");
  const markedRoot = join(dir, "DO_NOT_PRINT-root");
  renameSync(mono, markedMono);
  renameSync(root, markedRoot);
  writeLink(markedMono, markedRoot);
  writeFileSync(join(markedRoot, "coordination-kit.json"), "{");
  let message = failure(() => workspaceOf(markedMono)).message;
  expect(message).toBe(
    "the linked workspace is invalid (/: invalid JSON); restore the workspace and its " +
      "coordination-kit.json, or delete .coordination-kit/workspace.json",
  );
  expect(message).not.toContain("DO_NOT_PRINT");
  for (const [text, expected] of [
    ["{", "invalid JSON"],
    ['{"root":"/abs","schema":1}', "/root: must be a relative path"],
    ['{"root":"../root","schema":2}', "/schema: must be 1"],
    ['{"project":"x","root":"../root","schema":1}', "/project: unknown key"],
  ] as const) {
    writeFileSync(linkFile(markedMono), text);
    message = failure(() => workspaceOf(markedMono)).message;
    expect(message).toContain(".coordination-kit/workspace.json");
    expect(message).toContain(expected);
    expect(message).not.toContain("DO_NOT_PRINT");
  }
});

it("keeps confirmed missing links and workspaces repairable", () => {
  const { mono, root } = setup("../mono");
  writeLink(mono, root);
  rmSync(root, { recursive: true });
  expect(workspaceOf(mono)).toBeNull();
  mkdirSync(root);
  expect(workspaceOf(mono)).toBeNull();
  rmSync(linkFile(mono));
  expect(workspaceOf(mono)).toBeNull();
});

it("keeps a dangling or unreadable linked configuration unknown", () => {
  const { dir, mono, root } = setup("../mono");
  writeLink(mono, root);
  const config = join(root, "coordination-kit.json");
  rmSync(config);
  symlinkSync(join(dir, "DO_NOT_PRINT-target"), config);
  const dangling = failure(() => workspaceOf(mono));
  expect(dangling).toBeInstanceOf(WorkspaceUnknown);
  expect(dangling.message).not.toContain("DO_NOT_PRINT");

  rmSync(config);
  if (process.getuid?.() === 0) {
    return;
  }
  writeFileSync(config, "{}");
  chmodSync(config, 0);
  try {
    const unreadable = failure(() => workspaceOf(mono));
    expect(unreadable).toBeInstanceOf(WorkspaceUnknown);
    expect(unreadable.message).toContain("repair access and retry");
    expect(unreadable.message).not.toContain("DO_NOT_PRINT");
  } finally {
    chmodSync(config, 0o600);
  }
});

it("refuses a configured project realpath failure without echoing paths", () => {
  const { dir, mono, root } = setup("../dangling");
  symlinkSync(join(dir, "DO_NOT_PRINT-target"), join(dir, "dangling"));
  writeLink(mono, root);
  const error = failure(() => workspaceOf(mono));
  expect(error).toBeInstanceOf(WorkspaceUnknown);
  expect(error.message).toContain("the linked workspace is stale");
  expect(error.message).not.toContain("DO_NOT_PRINT");
});

it("refuses a dangling parent of a link without echoing its target", () => {
  const { dir, mono } = setup("../mono");
  symlinkSync(join(dir, "DO_NOT_PRINT-parent"), join(mono, ".coordination-kit"));
  const error = failure(() => workspaceOf(mono));
  expect(error).toBeInstanceOf(WorkspaceUnknown);
  expect(error.message).not.toContain("DO_NOT_PRINT");
  expect(lstatSync(join(mono, ".coordination-kit")).isSymbolicLink()).toBe(true);
});

it("refuses a dangling link without echoing its target", () => {
  const { dir, mono } = setup("../mono");
  symlinkLink(mono, join(dir, "DO_NOT_PRINT-target"));
  const error = failure(() => workspaceOf(mono));
  expect(error).toBeInstanceOf(WorkspaceUnknown);
  expect(error.message).toBe(
    ".coordination-kit/workspace.json is stale; restore the file, or delete it",
  );
  expect(error.message).not.toContain("DO_NOT_PRINT");
  expect(lstatSync(linkFile(mono)).isSymbolicLink()).toBe(true);
});

it("advises retry rather than deletion for other link read failures", () => {
  const { mono } = setup("../mono");
  symlinkLink(mono, "workspace.json");
  const error = failure(() => linkedWorkspace(mono));
  expect(error.message).toBe(".coordination-kit/workspace.json cannot be read; retry");
  expect(error.message).not.toContain("restore");
  expect(error.message).not.toContain("delete");
});

it("advises access repair for an unreadable link", () => {
  if (process.getuid?.() === 0) {
    return;
  }
  const { mono, root } = setup("../mono");
  writeLink(mono, root);
  chmodSync(linkFile(mono), 0);
  try {
    const error = failure(() => linkedWorkspace(mono));
    expect(error.message).toBe(
      ".coordination-kit/workspace.json cannot be read; repair access and retry",
    );
  } finally {
    chmodSync(linkFile(mono), 0o600);
  }
});

it("currentWorkspace refuses a dangling link but accepts a confirmed missing one", () => {
  const { dir, mono } = setup("../mono");
  const root = () => currentWorkspace({ cwd: mono, env: {} }, undefined).root;
  expect(root()).toBeNull();
  symlinkLink(mono, join(dir, "DO_NOT_PRINT-target"));
  const error = failure(root);
  expect(error).toBeInstanceOf(WorkspaceUnknown);
  expect(error.message).not.toContain("DO_NOT_PRINT");
});

it("currentWorkspace refuses a dangling working-directory symlink or parent", () => {
  const { dir } = setup();
  const cwd = join(dir, "DO_NOT_PRINT-cwd");
  symlinkSync(join(dir, "DO_NOT_PRINT-target"), cwd);
  const parent = join(dir, "DO_NOT_PRINT-parent");
  symlinkSync(join(dir, "DO_NOT_PRINT-parent-target"), parent);
  for (const folder of [cwd, join(parent, "child")]) {
    const error = failure(() => currentWorkspace({ cwd: folder, env: {} }, undefined));
    expect((error as NodeJS.ErrnoException).code).toBe("ENOENT");
  }
});

it("currentWorkspace propagates a failed working-directory lookup", () => {
  if (process.getuid?.() === 0) {
    return;
  }
  const { dir } = setup();
  const parent = join(dir, "private");
  const cwd = join(parent, "cwd");
  mkdirSync(cwd, { recursive: true });
  chmodSync(parent, 0);
  try {
    const error = failure(() => currentWorkspace({ cwd, env: {} }, undefined));
    expect(["EACCES", "EPERM"]).toContain((error as NodeJS.ErrnoException).code);
  } finally {
    chmodSync(parent, 0o700);
  }
});

it("currentWorkspace returns a confirmed missing working directory", () => {
  const { dir } = setup();
  const cwd = join(dir, "missing", "child");
  expect(currentWorkspace({ cwd, env: {} }, undefined)).toEqual({ folder: cwd, root: null });
});

it("currentWorkspace keeps a confirmed workspace owner", () => {
  const { mono, root } = setup("../mono");
  writeLink(mono, root);
  expect(currentWorkspace({ cwd: mono, env: {} }, undefined).root).toBe(root);
});
