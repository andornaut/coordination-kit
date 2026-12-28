import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { EXIT_OK, EXIT_REFUSED } from "../../core/cli/io.ts";
import { validateConfig } from "../../core/configuration/config.ts";
import { WorkspaceUnknown } from "../../core/configuration/workspaceLink.ts";
import { scratchDirectory } from "../../core/testFixtures.ts";
import type { Json } from "../../core/validate.ts";
import { runCli } from "../../testCli.ts";
import { planProjects } from "./projects.ts";

function failure(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected project planning to fail");
}

function planningFixture(projects: Record<string, { path: string }>) {
  const base = realpathSync(scratchDirectory("ck-projects-"));
  const root = join(base, "root");
  const checkout = join(base, "checkout");
  for (const path of [root, checkout]) {
    mkdirSync(join(path, ".git"), { recursive: true });
  }
  const raw: Json = { projects: { root: { path: "." }, ...projects }, schema: 4 };
  writeFileSync(join(root, "coordination-kit.json"), JSON.stringify(raw));
  return { base, root, checkout, raw, config: validateConfig(raw) };
}

function repository(path: string): void {
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "-q", "--initial-branch=main"], { cwd: path });
  writeFileSync(join(path, ".gitignore"), "/.coordination-kit/\n");
}

it("project add treats only a confirmed missing configured path as absent", () => {
  const { checkout, config, raw, root } = planningFixture({ gone: { path: "../gone" } });
  const planned = planProjects(root, { config, raw }, [checkout], {});
  expect(planned.results).toEqual([{ project: "checkout", duplicate: false, path: checkout }]);
  expect(Object.keys(planned.projects)).toEqual(["root", "gone", "checkout"]);
});

it("project add refuses a duplicate realpath failure without echoing paths", () => {
  const { base, checkout, config, raw, root } = planningFixture({
    broken: { path: "../dangling/project" },
  });
  symlinkSync(join(base, "DO_NOT_PRINT-target"), join(base, "dangling"));
  const error = failure(() => planProjects(root, { config, raw }, [checkout], {}));
  expect(error).toBeInstanceOf(WorkspaceUnknown);
  expect(error.message).toBe(
    "the project checkout cannot be resolved; repair access or restore it, then retry",
  );
  expect(error.message).not.toContain("DO_NOT_PRINT");
  expect(error.message).not.toContain(base);
});

it("init and project add refuse unknown ownership without creating or replacing files", async () => {
  const base = realpathSync(scratchDirectory("ck-project-command-"));
  const root = join(base, "root");
  const checkout = join(base, "checkout");
  repository(root);
  repository(checkout);
  const env = { HOME: base, PATH: process.env.PATH };
  const at = (cwd: string, ...argv: string[]) =>
    runCli(cwd, env, ["--workspace", cwd, "--format=json", ...argv]);
  const initialized = await at(root, "init", "--project", "root");
  expect(initialized.code, initialized.err).toBe(EXIT_OK);
  const before = readFileSync(join(root, "coordination-kit.json"));

  const link = join(checkout, ".coordination-kit", "workspace.json");
  mkdirSync(join(checkout, ".coordination-kit"), { recursive: true });
  symlinkSync(join(base, "DO_NOT_PRINT-target"), link);
  const fromInit = await at(checkout, "init", "--project", "checkout");
  expect(fromInit.code, fromInit.err).toBe(EXIT_REFUSED);
  const fromAdd = await at(root, "project", "add", checkout);
  expect(fromAdd.code, fromAdd.err).toBe(EXIT_REFUSED);
  for (const result of [fromInit, fromAdd]) {
    expect(result.err).toContain('"error":"workspace-unknown"');
    expect(result.err).not.toContain("DO_NOT_PRINT");
    expect(result.err).not.toContain(checkout);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  }
  expect(existsSync(join(checkout, "coordination-kit.json"))).toBe(false);
  expect(readFileSync(join(root, "coordination-kit.json"))).toEqual(before);
});
