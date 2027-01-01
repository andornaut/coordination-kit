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

import { runningClient } from "../../adapters/claude/testFixture.ts";
import { wakeFilePath } from "../../adapters/shared/wakeFile.ts";
import { EXIT_OK, EXIT_REFUSED } from "../../core/cli/io.ts";
import { validateConfig } from "../../core/configuration/config.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { WorkspaceUnknown } from "../../core/configuration/workspaceLink.ts";
import { scratchDirectory } from "../../core/testFixtures.ts";
import type { Json } from "../../core/validate.ts";
import { registerSessions } from "../../registry/testRegistry.ts";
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

it("has the configured coordinator administer a workspace whose folder is no project", async () => {
  const base = realpathSync(scratchDirectory("ck-coordinator-"));
  const root = join(base, "root");
  const names = ["shop", "kit", "extra", "more", "last"];
  const [shop, kit, extra, more, last] = names.map((name) => join(base, name));
  [root, shop!, kit!, extra!, more!, last!].forEach(repository);
  const as =
    (session?: string) =>
    (...argv: string[]) =>
      runCli(root, { CLAUDE_CODE_SESSION_ID: session, HOME: base, PATH: process.env.PATH }, [
        "--workspace",
        root,
        "--format=json",
        ...argv,
      ]);
  const ok = async (run: ReturnType<typeof runCli>) => {
    const { code, err, json } = await run;
    expect(code, err).toBe(EXIT_OK);
    return json!;
  };
  const operator = as();
  const build = as("00000000-0000-4000-8000-000000000001");
  const review = as("00000000-0000-4000-8000-000000000002");
  const other = as("00000000-0000-4000-8000-000000000003");
  await ok(operator("init", "--project", "root"));
  await ok(operator("project", "add", shop!, "--role", "build", "--role", "review"));
  await ok(operator("project", "add", kit!));
  const file = join(root, "coordination-kit.json");
  writeFileSync(
    file,
    JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), coordinator: "shop" }),
  );
  await ok(operator("project", "remove", "root"));
  await ok(build("session", "join", "shop/build"));
  await ok(review("session", "join", "shop/review"));
  await ok(other("session", "join", "kit"));

  // Nothing is in another workspace here, and --move is still the coordinator's.
  expect(await other("project", "add", extra!, "--move")).toMatchObject({
    code: EXIT_REFUSED,
    err: '{"error":"caller-unauthorized","reason":"run as the operator or a session of shop"}\n',
  });
  await ok(review("project", "add", extra!, "--move"));
  // Any session adds a project, also one of a one-off task.
  await ok(other("project", "add", more!));
  const conversation = "00000000-0000-4000-8000-000000000004";
  registerSessions(loadLayout(root), [{ address: "kit/task-1", conversation, harness: "claude" }]);
  await ok(as(conversation)("project", "add", last!));
  const layout = loadLayout(root);
  expect(Object.keys(layout.config.projects)).toEqual(["shop", "kit", "extra", "more", "last"]);

  // A folder in place of the wake file fails each wake.
  await runningClient(layout, "kit");
  mkdirSync(wakeFilePath(layout, "kit"), { recursive: true });
  for (let n = 0; n < 3; n++) {
    // eslint-disable-next-line no-await-in-loop
    const sent = await ok(review("msg", "send", "--to", "kit", "--body", `Hello ${n}.`));
    expect(sent.wake).toMatchObject({ status: "failed" });
  }
  expect((await ok(build("msg", "list"))).messages).toMatchObject([
    {
      body: expect.stringContaining("Wakes for kit keep failing: 3 refused or failed"),
      from: "coordination-kit/watchdog",
    },
  ]);
});

it("names a plain session start when the tmux sessions get or lose the workspace's name", async () => {
  const base = realpathSync(scratchDirectory("ck-tmux-names-"));
  const root = join(base, "hub");
  for (const name of ["hub", "ada", "bob"]) {
    repository(join(base, name));
  }
  writeFileSync(
    join(root, "coordination-kit.json"),
    JSON.stringify({ projects: { hub: { path: "." } }, schema: 4 }),
  );
  registerSessions(loadLayout(root), [
    { address: "hub", conversation: "00000000-0000-4000-8000-000000000001", harness: "pi" },
  ]);
  const plain = async (...argv: string[]) => {
    const { code, err, json } = await runCli(
      root,
      { HOME: "/nonexistent", PATH: process.env.PATH },
      ["--format=json", "project", ...argv],
    );
    expect(code, err).toBe(EXIT_OK);
    return (json!.next as string[]).some((command) => command.endsWith(" session start"));
  };
  expect(await plain("add", "../ada")).toBe(true);
  expect(await plain("add", "../bob")).toBe(false);
  expect(await plain("remove", "bob")).toBe(false);
  expect(await plain("remove", "ada")).toBe(true);
});
