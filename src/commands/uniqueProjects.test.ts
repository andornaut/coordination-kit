// A project ID is unique among the workspaces of a user: the commands that would give a second
// workspace one refuse, and those that meet a duplicate say so.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { beforeEach, expect, it, vi } from "vitest";

import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { rememberWorkspace, workspaceWith } from "../core/configuration/findWorkspace.ts";
import * as lock from "../core/files/lock.ts";
import { scratchDirectory, writeFixtureJson } from "../core/testFixtures.ts";
import { runCli } from "../testCli.ts";
import { unreadableNote } from "./namedWorkspace.ts";

const CONFIG = "coordination-kit.json";
const ENV = { HOME: "/nonexistent/fixture", PATH: process.env.PATH };

let base: string;
beforeEach(() => {
  vi.stubEnv("XDG_STATE_HOME", scratchDirectory("user-state-"));
  base = realpathSync(scratchDirectory("ck-unique-"));
});

const records = () => join(process.env.XDG_STATE_HOME!, "coordination-kit", "workspaces");

function repository(...path: string[]): string {
  const root = join(base, ...path);
  mkdirSync(root, { recursive: true });
  execFileSync("git", ["init", "-q", "--initial-branch=main"], { cwd: root });
  writeFileSync(join(root, ".gitignore"), "/.coordination-kit/\n");
  return root;
}

/** Write a configuration with the project ID to ROOT. */
const configure = (root: string, id: string) =>
  writeFixtureJson(join(root, CONFIG), { projects: { [id]: { path: "." } }, schema: 4 });

/** A recorded workspace at PATH with the project ID. */
function workspace(id: string, ...path: string[]): string {
  const root = repository(...path);
  configure(root, id);
  rememberWorkspace(root);
  return root;
}

const run = (root: string, ...argv: string[]) => runCli(root, ENV, ["--format=json", ...argv]);
const read = (root: string) => readFileSync(join(root, CONFIG), "utf8");

/** Expect the refusal of `app`, which the workspace at `other` has. */
function expectTaken({ code, err }: { code: number; err: string }, other: string): void {
  expect(code, err).toBe(EXIT_REFUSED);
  const { error, reason } = JSON.parse(err) as { error: string; reason: string };
  expect(error).toBe("name-taken");
  expect(reason).toContain(`another workspace has a project app: ${other}`);
}

it("init refuses a given and a derived ID of another workspace before it writes", async () => {
  const other = workspace("app", "other");
  const root = repository("new", "app");
  expectTaken(await run(root, "init"), other);
  expectTaken(await run(root, "init", "--project", "app"), other);
  expect([existsSync(join(root, CONFIG)), existsSync(join(root, ".coordination-kit"))]).toEqual([
    false,
    false,
  ]);
  expect((await run(root, "init", "--project", "app-two")).code).toBe(EXIT_OK);
});

it("init records its workspace, and a repeat finishes also with a duplicate", async () => {
  const root = repository("app");
  expect((await run(root, "init")).code).toBe(EXIT_OK);
  expect(workspaceWith("app")).toBe(root);
  workspace("app", "other");
  const again = await run(root, "init");
  expect(again.code, again.err).toBe(EXIT_OK);
});

it("project add refuses an ID of another workspace before it writes, and repeats", async () => {
  const other = workspace("app", "other");
  const root = workspace("hub", "hub");
  const app = repository("app");
  const before = read(root);
  expectTaken(await run(root, "project", "add", app), other);
  expect(read(root)).toBe(before);
  expect([existsSync(join(app, "docs")), existsSync(join(app, ".coordination-kit"))]).toEqual([
    false,
    false,
  ]);
  const add = ["project", "add", app, "--project", "paint"];
  expect((await run(root, ...add)).code).toBe(EXIT_OK);
  workspace("paint", "third");
  expect((await run(root, ...add)).json).toMatchObject({ duplicate: true });
});

it("project rename refuses an ID of another workspace before it writes, and a repeat finishes", async () => {
  const other = workspace("app", "other");
  const root = workspace("hub", "hub");
  const before = read(root);
  expectTaken(await run(root, "project", "rename", "hub", "app"), other);
  expect(read(root)).toBe(before);
  // An interrupted rename wrote the configuration before the other workspace got the name.
  configure(root, "app");
  const resumed = await run(root, "project", "rename", "hub", "app");
  expect(resumed.code, resumed.err).toBe(EXIT_OK);
  expect(resumed.json).toMatchObject({ resumed: true });
});

it("ignores the own root under another path, and a folder that is gone or has no configuration", async () => {
  const root = workspace("hub", "hub");
  const link = join(base, "link");
  symlinkSync(root, link);
  // A record of an earlier release can hold the path of the link.
  writeFileSync(join(records(), "0".repeat(16)), `${link}\n`);
  expect(workspaceWith("hub")).toBe(root);
  expect((await run(base, "--workspace", link, "check")).err).not.toContain("name-taken");
  rmSync(workspace("app", "gone"), { recursive: true });
  rmSync(join(workspace("app", "bare"), CONFIG));
  const renamed = await run(root, "project", "rename", "hub", "app");
  expect(renamed.code, renamed.err).toBe(EXIT_OK);
});

it("check reports a duplicate, a start refuses it, and commands that read work", async () => {
  const root = workspace("app", "app");
  const other = workspace("app", "clone");
  const checked = await run(root, "check");
  expect(checked.code).toBe(EXIT_INVALID);
  expect(checked.json!.problems).toContainEqual({
    code: "name-taken",
    message: `another workspace has a project of this name, ${other}: rename one with project rename app NEW`,
    path: ".",
    subject: "app",
  });
  for (const argv of [["start"], ["start", "app"], ["restart", "--all"], ["restart", "app"]]) {
    // eslint-disable-next-line no-await-in-loop
    expectTaken(await run(root, "session", ...argv), other);
  }
  for (const argv of [["status"], ["session", "list"], ["msg", "history"], ["work", "list"]]) {
    // eslint-disable-next-line no-await-in-loop
    const { code, err } = await run(root, ...argv);
    expect(code, err).toBe(EXIT_OK);
  }
  // The rename that the messages name repairs it.
  expect((await run(root, "project", "rename", "app", "paint")).code).toBe(EXIT_OK);
  expect(JSON.stringify((await run(root, "check")).json)).not.toContain("name-taken");
});

it.each([
  ["init", (root: string) => run(root, "init", "--project", "app")],
  ["project add", (root: string) => run(root, "project", "add", repository("x", "app"))],
  ["project rename", (root: string) => run(root, "project", "rename", "hub", "app")],
])("%s checks the names once no other command changes them", async (name, change) => {
  const root = name === "init" ? repository("hub") : workspace("hub", "hub");
  const { holdLock } = lock;
  let other = "";
  const spy = vi.spyOn(lock, "holdLock").mockImplementation((path, options) => {
    if (path.endsWith("/coordination-kit/projects.lock")) {
      // The other command had the lock until now.
      other = workspace("app", "other");
    }
    return holdLock(path, options);
  });
  try {
    expectTaken(await change(root), other);
  } finally {
    spy.mockRestore();
  }
  expect(existsSync(join(root, CONFIG)) && read(root).includes('"app"')).toBe(false);
});

it("works with a state directory that cannot be written", async () => {
  chmodSync(process.env.XDG_STATE_HOME!, 0o500);
  try {
    const { code, err } = await run(repository("app"), "init");
    expect(code, err).toBe(EXIT_OK);
  } finally {
    chmodSync(process.env.XDG_STATE_HOME!, 0o700);
  }
});

/** The files of the records. */
const recorded = () => (existsSync(records()) ? readdirSync(records()) : []);

it("a linked worktree is no workspace, also with a record of an earlier release", async () => {
  const root = repository("one");
  expect((await run(root, "init", "--project", "app")).code).toBe(EXIT_OK);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", ...args], {
      cwd: root,
    });
  git("add", "-A");
  git("commit", "-qm", "First");
  const tree = join(root, ".worktrees", "w1");
  git("worktree", "add", "-q", tree);
  const before = recorded();
  const refused = await run(tree, "--workspace", tree, "init");
  expect(refused.err).toContain("checkout-not-primary");
  rememberWorkspace(tree);
  expect(recorded()).toEqual(before);
  writeFileSync(join(records(), "0".repeat(16)), `${tree}\n`);
  expect(workspaceWith("app")).toBe(root);
  const { json } = await run(root, "check");
  expect(JSON.stringify(json)).not.toContain("name-taken");
});

it("a command records its workspace only when it succeeds", async () => {
  const root = repository("one");
  configure(root, "app");
  expect((await run(root, "msg", "show", "none")).code).not.toBe(EXIT_OK);
  expect((await run(root, "msg", "list", "--no-such-option")).code).toBe(EXIT_USAGE);
  expect(recorded()).toEqual([]);
  expect((await run(root, "session", "list")).code).toBe(EXIT_OK);
  expect(recorded()).toHaveLength(1);
});

it("an unreadable record stops no command, and check names it", async () => {
  const root = workspace("app", "one");
  const stray = join(records(), "stray");
  mkdirSync(stray);
  const { json } = await run(root, "check");
  expect(json!.warnings).toContainEqual(
    expect.objectContaining({ code: "workspace-record-unreadable", subject: stray }),
  );
  expect((await run(repository("two"), "init")).code).toBe(EXIT_OK);
  expect(unreadableNote()).toContain(stray);
});
