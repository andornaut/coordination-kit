import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { linkedWorkspace, linkFile, workspaceOf, writeLink } from "./workspaceLink.ts";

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
  const failure = (action: () => unknown): Error => {
    try {
      action();
    } catch (error) {
      return error as Error;
    }
    throw new Error("expected the workspace read to fail");
  };
  let message = failure(() => workspaceOf(markedMono)).message;
  expect(message).toBe(
    "the linked workspace is invalid (/: invalid JSON); restore the workspace and its " +
      "coordination-kit.json, or delete .coordination-kit/workspace.json",
  );
  expect(message).not.toContain("DO_NOT_PRINT");
  rmSync(markedRoot, { recursive: true });
  message = failure(() => workspaceOf(markedMono)).message;
  expect(message).toBe(
    "the linked workspace cannot be read; restore the workspace and its coordination-kit.json, " +
      "or delete .coordination-kit/workspace.json",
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
