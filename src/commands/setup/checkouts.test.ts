import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";

import { expect, it } from "vitest";

import { validateConfig } from "../../core/configuration/config.ts";
import { linkFile, WorkspaceUnknown } from "../../core/configuration/workspaceLink.ts";
import type { GitRunner } from "../../core/git.ts";
import { scratchDirectory } from "../../core/testFixtures.ts";
import type { Json } from "../../core/validate.ts";
import { applyCheckout, checkoutPlan, workspaceCheckouts } from "./checkouts.ts";

const git: GitRunner = (cwd, args) => {
  if (args.includes("--show-toplevel")) {
    return `${cwd}\n${join(cwd, ".git")}\n`;
  }
  if (args.includes("check-ignore")) {
    return "";
  }
  throw new Error(`unexpected Git arguments: ${args.join(" ")}`);
};

function failure(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected checkout planning to fail");
}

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

function writeLinkText(checkout: string, root: string): void {
  mkdirSync(join(checkout, ".coordination-kit"), { recursive: true });
  writeFileSync(linkFile(checkout), JSON.stringify({ root: relative(checkout, root), schema: 1 }));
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

it("init creates a confirmed missing link and refuses to replace a dangling one", () => {
  const { base, checkout, config, root } = fixture({ alpha: { path: "../checkout" } });
  const found = workspaceCheckouts(git, { config, root });
  expect(found.unavailable).toEqual([]);
  const plan = checkoutPlan(git, checkout, root);
  expect(plan.link).toMatchObject({ action: "create" });
  applyCheckout(plan);
  expect(JSON.parse(readFileSync(linkFile(checkout), "utf8"))).toEqual({
    root: relative(checkout, root),
    schema: 1,
  });

  rmSync(linkFile(checkout));
  symlinkSync(join(base, "DO_NOT_PRINT-target"), linkFile(checkout));
  const error = failure(() => applyCheckout(plan));
  expect(error).toBeInstanceOf(WorkspaceUnknown);
  expect(error.message).not.toContain("DO_NOT_PRINT");
  expect(lstatSync(linkFile(checkout)).isSymbolicLink()).toBe(true);
});

it("refuses to apply a stale plan over another workspace's link", () => {
  const { base, checkout, root } = fixture({ alpha: { path: "../checkout" } });
  const plan = checkoutPlan(git, checkout, root);
  const other = join(base, "other");
  mkdirSync(join(other, ".git"), { recursive: true });
  writeFileSync(
    join(other, "coordination-kit.json"),
    JSON.stringify({ projects: { alpha: { path: "../checkout" } }, schema: 4 }),
  );
  writeLinkText(checkout, other);
  const error = failure(() => applyCheckout(plan));
  expect(error).toMatchObject({ code: "project-root-conflict" });
  expect(error.message).not.toContain(base);
  expect(JSON.parse(readFileSync(linkFile(checkout), "utf8"))).toEqual({
    root: relative(checkout, other),
    schema: 1,
  });
});

it("move replaces the link of the owner authorized at planning", () => {
  const { base, checkout, config, root } = fixture({ alpha: { path: "../checkout" } });
  const from = join(base, "source");
  mkdirSync(join(from, ".git"), { recursive: true });
  writeFileSync(
    join(from, "coordination-kit.json"),
    JSON.stringify({ projects: { alpha: { path: "../checkout" } }, schema: 4 }),
  );
  writeLinkText(checkout, from);
  const found = workspaceCheckouts(git, { config, root }, from);
  expect(found.unavailable).toEqual([]);
  const plan = checkoutPlan(git, checkout, root);
  expect(plan.link).toMatchObject({ action: "update" });
  applyCheckout(plan);
  expect(JSON.parse(readFileSync(linkFile(checkout), "utf8"))).toEqual({
    root: relative(checkout, root),
    schema: 1,
  });
});

it("move repairs a confirmed stale link but leaves unknown ownership untouched", () => {
  const { base, checkout, config, root } = fixture({ alpha: { path: "../checkout" } });
  const from = join(base, "source");
  writeLinkText(checkout, from);
  const stale = workspaceCheckouts(git, { config, root }, from);
  expect(stale.unavailable).toEqual([]);
  expect(stale.checkouts.map(({ folder }) => folder)).toEqual([root, checkout]);
  const plan = checkoutPlan(git, checkout, root);
  expect(plan.link).toMatchObject({ action: "update" });
  applyCheckout(plan);
  expect(JSON.parse(readFileSync(linkFile(checkout), "utf8"))).toEqual({
    root: relative(checkout, root),
    schema: 1,
  });

  rmSync(linkFile(checkout));
  symlinkSync(join(base, "DO_NOT_PRINT-target"), linkFile(checkout));
  const unknown = workspaceCheckouts(git, { config, root }, from);
  expect(unknown.checkouts.map(({ folder }) => folder)).toEqual([root]);
  expect(unknown.unavailable).toEqual([{ project: "alpha", reason: "workspace-unknown" }]);
  expect(lstatSync(linkFile(checkout)).isSymbolicLink()).toBe(true);
});
