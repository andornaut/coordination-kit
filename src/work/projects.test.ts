import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { type Layout, loadLayout } from "../core/configuration/layout.ts";
import { GitError, type GitRunner } from "../core/git.ts";
import { scratchDirectory } from "../core/testFixtures.ts";
import { listProjects, projectAt, projectCheckout } from "./projects.ts";

interface Resolution {
  readonly checkout: string;
  readonly remotes?: string | Error;
  readonly head?: string | Error;
}

function makeLayout(projects: Readonly<Record<string, string>>): Layout {
  const root = scratchDirectory("ck-projects-");
  writeFileSync(
    join(root, "coordination-kit.json"),
    `${JSON.stringify({
      projects: Object.fromEntries(Object.entries(projects).map(([id, path]) => [id, { path }])),
      schema: 4,
    })}\n`,
  );
  return loadLayout(root);
}

function makeCheckout(layout: Layout, path: string): string {
  const checkout = join(layout.root, path);
  mkdirSync(checkout, { recursive: true });
  return realpathSync(checkout);
}

/** A Git runner for checkout resolution, with explicit remote and HEAD results or failures. */
function resolutionGit(resolutions: Readonly<Record<string, Resolution>>): GitRunner {
  return (cwd, args) => {
    if (args[0] === "rev-parse") {
      const found = Object.values(resolutions).find(
        ({ checkout }) => cwd === checkout || cwd.startsWith(`${checkout}/`),
      );
      if (found !== undefined) {
        return `${found.checkout}\n${join(found.checkout, ".git")}\n`;
      }
    }
    const found = resolutions[cwd];
    if (found !== undefined && args[0] === "remote") {
      const result = found.remotes ?? "";
      if (result instanceof Error) {
        throw result;
      }
      return result;
    }
    if (found !== undefined && args[0] === "symbolic-ref") {
      const result = found.head ?? "";
      if (result instanceof Error) {
        throw result;
      }
      return result;
    }
    throw new Error(`unexpected Git call in ${cwd}: ${args.join(" ")}`);
  };
}

const unexpectedGit: GitRunner = () => {
  throw new Error("unexpected Git call");
};

it("keeps confirmed empty remotes and a missing remote HEAD on their documented fallbacks", () => {
  const layout = makeLayout({ sample: "project" });
  const checkout = makeCheckout(layout, "project");
  const withoutRemote = listProjects(
    resolutionGit({ [checkout]: { checkout, remotes: "" } }),
    layout,
  )[0]!;
  expect(withoutRemote).toMatchObject({
    branch: "main",
    branchSource: "fallback",
    checkout,
    reason: null,
    remote: null,
    remotes: [],
  });
  expect(withoutRemote.gitFailed).toBeUndefined();

  const withoutHead = listProjects(
    resolutionGit({
      [checkout]: {
        checkout,
        head: new GitError("git-failed: fatal: missing", 1),
        remotes: "origin\n",
      },
    }),
    layout,
  )[0]!;
  expect(withoutHead).toMatchObject({
    branch: "main",
    branchSource: "fallback",
    checkout,
    reason: null,
    remote: "origin",
    remotes: ["origin"],
  });
  expect(withoutHead.gitFailed).toBeUndefined();
});

it("distinguishes a missing project path from a filesystem resolution failure", () => {
  const missingLayout = makeLayout({ sample: "missing" });
  const missing = listProjects(unexpectedGit, missingLayout)[0]!;
  expect(missing).toMatchObject({ checkout: null, reason: "project-path-missing" });
  expect(missing.gitFailed).toBeUndefined();
  expect(() => projectCheckout(missing)).toThrow(
    expect.objectContaining({ code: "project-unavailable" }),
  );

  const loopLayout = makeLayout({ sample: "loop" });
  symlinkSync("loop", join(loopLayout.root, "loop"));
  const loop = listProjects(unexpectedGit, loopLayout)[0]!;
  expect(loop).toMatchObject({
    checkout: null,
    gitFailed: true,
    reason: expect.stringContaining("ELOOP"),
  });
  expect(() => projectCheckout(loop)).toThrow(
    expect.objectContaining({ code: "project-git-failed" }),
  );
});

it("keeps other projects available when one remote lookup fails", () => {
  const layout = makeLayout({ alpha: "alpha", beta: "beta" });
  const alpha = makeCheckout(layout, "alpha");
  const beta = makeCheckout(layout, "beta");
  const failure = new GitError("git-failed: fatal: bad remote", 128);
  const projects = listProjects(
    resolutionGit({
      [alpha]: {
        checkout: alpha,
        head: "refs/remotes/origin/main\n",
        remotes: "origin\n",
      },
      [beta]: { checkout: beta, remotes: failure },
    }),
    layout,
  );
  expect(projects[0]).toMatchObject({
    branch: "main",
    branchSource: "remote",
    checkout: alpha,
    id: "alpha",
    reason: null,
    remote: "origin",
  });
  expect(projects[1]).toMatchObject({
    checkout: null,
    gitFailed: true,
    id: "beta",
    reason: failure.message,
  });
  expect(() => projectCheckout(projects[1]!)).toThrow(
    expect.objectContaining({ code: "project-git-failed", reason: failure.message }),
  );
});

it("records unexpected symbolic-ref failures without discarding the remote name", () => {
  for (const failure of [
    new Error("symbolic ref failed"),
    new GitError("git-failed: fatal: bad ref", 128),
  ]) {
    const layout = makeLayout({ sample: "project" });
    const checkout = makeCheckout(layout, "project");
    const project = listProjects(
      resolutionGit({
        [checkout]: { checkout, head: failure, remotes: "origin\n" },
      }),
      layout,
    )[0]!;
    expect(project).toMatchObject({
      checkout: null,
      gitFailed: true,
      reason: failure.message,
      remote: "origin",
      remotes: ["origin"],
    });
    expect(() => projectCheckout(project)).toThrow(
      expect.objectContaining({ code: "project-git-failed", reason: failure.message }),
    );
  }
});

it("finds the project of an inner repository before the one whose folder holds it", () => {
  const layout = makeLayout({ a: "outer", b: "outer/inner" });
  const outer = makeCheckout(layout, "outer");
  const inner = makeCheckout(layout, "outer/inner");
  const git = resolutionGit({
    [inner]: { checkout: inner, remotes: "" },
    [outer]: { checkout: outer, remotes: "" },
  });
  const projects = listProjects(git, layout);
  expect(projectAt(git, projects, inner)?.id).toBe("b");
  expect(projectAt(git, projects, outer)?.id).toBe("a");
});

it("uses plain containment only outside Git or at a confirmed missing caller path", () => {
  const layout = makeLayout({ sample: "project" });
  const checkout = makeCheckout(layout, "project");
  const projects = listProjects(resolutionGit({ [checkout]: { checkout, remotes: "" } }), layout);
  const outside: GitRunner = () => {
    throw new GitError(
      "git-failed: fatal: not a git repository (or any of the parent directories): .git",
      128,
    );
  };
  expect(projectAt(outside, projects, checkout)?.id).toBe("sample");
  expect(projectAt(unexpectedGit, projects, join(checkout, "missing"))).toBeUndefined();

  const failure = new GitError("git-failed: fatal: bad revision", 128);
  const broken: GitRunner = () => {
    throw failure;
  };
  expect(() => projectAt(broken, projects, checkout)).toThrow(
    expect.objectContaining({ code: "project-git-failed", reason: failure.message }),
  );
});
