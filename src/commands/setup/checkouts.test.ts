import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { validateConfig } from "../../core/configuration/config.ts";
import { rememberWorkspace } from "../../core/configuration/findWorkspace.ts";
import type { GitRunner } from "../../core/git.ts";
import { scratchDirectory, writeFixtureJson } from "../../core/testFixtures.ts";
import type { Json } from "../../core/validate.ts";
import { workspaceCheckouts } from "./checkouts.ts";

const git: GitRunner = (cwd, args) => {
  if (args.includes("--show-toplevel")) {
    return `${cwd}\n${join(cwd, ".git")}\n`;
  }
  throw new Error(`unexpected Git arguments: ${args.join(" ")}`);
};

function fixture(projects: Record<string, { path: string }>) {
  const base = realpathSync(scratchDirectory("ck-checkouts-"));
  const root = join(base, "root");
  const checkout = join(base, "checkout");
  for (const path of [root, checkout]) {
    mkdirSync(join(path, ".git"), { recursive: true });
  }
  const raw: Json = { projects: { root: { path: "." }, ...projects }, schema: 4 };
  return { base, root, checkout, config: validateConfig(raw) };
}

it("distinguishes a confirmed missing project path from a realpath failure", () => {
  const { base, config, root } = fixture({
    gone: { path: "../gone" },
    broken: { path: "../dangling/project" },
  });
  symlinkSync(join(base, "DO_NOT_PRINT-target"), join(base, "dangling"));
  const result = workspaceCheckouts(git, { config, root });
  expect(result.unavailable).toEqual([
    { project: "gone", reason: "project-path-missing" },
    { project: "broken", reason: "project-checkout-unavailable" },
  ]);
});

it("leaves out a checkout that another workspace has, unless that one gives it up", () => {
  const { base, checkout, config, root } = fixture({ alpha: { path: "../checkout" } });
  const from = join(base, "source");
  mkdirSync(from);
  writeFixtureJson(join(from, "coordination-kit.json"), {
    projects: { alpha: { path: "../checkout" } },
    schema: 4,
  });
  rememberWorkspace(from);
  expect(workspaceCheckouts(git, { config, root })).toEqual({
    checkouts: [{ folder: root, projects: ["root"] }],
    unavailable: [{ project: "alpha", reason: "project-root-conflict" }],
  });
  const given = workspaceCheckouts(git, { config, root }, from);
  expect(given.unavailable).toEqual([]);
  expect(given.checkouts.map(({ folder }) => folder)).toEqual([root, checkout]);
});
