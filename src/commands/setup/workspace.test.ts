import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { expect, it, onTestFinished, vi } from "vitest";

import { main } from "../../cli.ts";
import {
  EXIT_INVALID,
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_USAGE,
  type Handler,
} from "../../core/cli/io.ts";
import { holdLock, LockBusy, LockMissing } from "../../core/files/lock.ts";
import { systemGit } from "../../core/git.ts";
import type { SystemPorts } from "../../launch/index.ts";
import { runCli } from "../../testCli.ts";
import { initWith } from "./init.ts";
import { shortName } from "./projects.ts";

const git = systemGit({});
const VERSION = "34.0.0";
const IGNORE = "/node_modules/\n/.*-kit/\n";
const archive = (version: string) =>
  `https://github.com/andornaut/coordination-kit/releases/download/v${version}/` +
  `coordination-kit-${version}.tgz`;
const PACKAGE = "@andornaut/coordination-kit";

const ownerFailure = vi.hoisted(() => ({ error: null as Error | null }));

// Inject an ownership failure while every other filesystem operation keeps its real implementation.
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    fchownSync: (fd: number, uid: number, gid: number) => {
      if (ownerFailure.error !== null) {
        throw ownerFailure.error;
      }
      actual.fchownSync(fd, uid, gid);
    },
  };
});

/** Whether another open file description holds the lock at `path`. */
function lockHeld(path: string): boolean {
  try {
    holdLock(path, { nonBlocking: true, readOnly: true }).release();
    return false;
  } catch (error) {
    if (error instanceof LockBusy) {
      return true;
    }
    if (error instanceof LockMissing) {
      return false;
    }
    throw error;
  }
}

function fileOwner(path: string): { readonly uid: number; readonly gid: number } {
  const found = lstatSync(path);
  return { uid: found.uid, gid: found.gid };
}

/** Change to a different owner when permitted, and return the owner that must be preserved. */
function ownerToPreserve(path: string): { readonly uid: number; readonly gid: number } {
  const current = fileOwner(path);
  const uid = current.uid === 0 ? 1 : 0;
  const gid = current.gid === 0 ? 1 : 0;
  try {
    chownSync(path, uid, gid);
  } catch {
    // Keep the current owner when the test user cannot change it.
  }
  return fileOwner(path);
}

/** Empty Git repositories `names` beside each other, and `init` of version 34.0.0 in the first. */
function repositories(...names: string[]) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ck-init-")));
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }));
  for (const name of names) {
    mkdirSync(join(dir, name));
    git(join(dir, name), ["init", "-q", "-b", "main"]);
  }
  const root = join(dir, names[0]!);
  writeFileSync(join(root, ".gitignore"), IGNORE);
  const file = (name: string) => join(root, name);
  const read = (name: string) => readFileSync(file(name), "utf8");
  const write = (name: string, text: string) => {
    mkdirSync(dirname(file(name)), { recursive: true });
    writeFileSync(file(name), text);
  };
  const installed = (version: string) =>
    write(`node_modules/${PACKAGE}/package.json`, JSON.stringify({ version }));
  /** The version that package.json names, at each run of npm. */
  const installs: string[] = [];
  const ports = {
    install: (): void => {
      const { dependencies, devDependencies } = JSON.parse(read("package.json"));
      const spec = { ...devDependencies, ...dependencies }[PACKAGE] as string;
      const version = /(\d+\.\d+\.\d+)(?:\.tgz)?$/.exec(spec)![1]!;
      installs.push(version);
      write("package-lock.json", "{}");
      installed(version);
    },
    launch: {} as SystemPorts,
    version: VERSION,
  };
  /** Name the kit in package.json as `spec`. */
  const name = (spec: string, field = "devDependencies") =>
    write("package.json", `${JSON.stringify({ [field]: { [PACKAGE]: spec }, name: "games" })}\n`);
  const run = async (handler: Handler, args: string[], env: NodeJS.ProcessEnv = {}) => {
    let out = "";
    let err = "";
    const io = {
      cwd: dir,
      entry: "/npx/dist/cli.js",
      env: { HOME: dir, ...env },
      err: (line: string) => (err += line),
      format: "json" as const,
      out: (line: string) => (out += line),
    };
    const code = await handler(io, root, args);
    const refusal =
      code === EXIT_REFUSED ? (JSON.parse(err) as { error: string; reason?: string }) : null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { code, err, json: (out === "" ? null : JSON.parse(out)) as any, refusal };
  };
  const cli = (env: NodeJS.ProcessEnv, ...args: string[]) =>
    run((io) => main(io, ["--workspace", root, "--format=json", ...args]), [], env);
  return {
    add: (...args: string[]) => cli({}, "project", "add", ...args),
    cli,
    dir,
    file,
    init: (...args: string[]) => run((io, at, argv) => initWith(ports)(io, at, argv), args),
    installed,
    installs,
    json: (path: string) => JSON.parse(read(path)),
    name,
    ports,
    read,
    root,
    write,
  };
}

it("adds each checkout as a project, with its files, link and next commands", async () => {
  const { add, dir, init, json, read, root } = repositories("games", "ada", "Dog.Walks");
  expect((await init()).code).toBe(EXIT_OK);
  expect(json("coordination-kit.json")).toEqual({ projects: { games: { path: "." } }, schema: 4 });
  const { code, err, json: report } = await add("ada", "Dog.Walks", "ada");
  expect(code, err).toBe(EXIT_OK);
  expect(json("coordination-kit.json")).toEqual({
    projects: {
      ada: { path: "../ada" },
      "dog-walks": { path: "../Dog.Walks", short: "dog" },
      games: { path: "." },
    },
    schema: 4,
  });
  const prefix = `node /npx/dist/cli.js --workspace ${root}`;
  expect(report).toEqual({
    workspace: root,
    projects: [
      { project: "ada", duplicate: false, path: join(dir, "ada") },
      { project: "dog-walks", duplicate: false, path: join(dir, "Dog.Walks") },
    ],
    commit: [
      join(root, "coordination-kit.json"),
      join(dir, "ada/docs/work/.gitkeep"),
      join(dir, "Dog.Walks/docs/work/.gitkeep"),
    ],
    config: join(root, "coordination-kit.json"),
    duplicate: false,
    files: [
      { action: "create", path: join(dir, "ada/docs/work/.gitkeep") },
      { action: "create", path: join(dir, "Dog.Walks/docs/work/.gitkeep") },
      { action: "create", path: join(dir, "ada/.coordination-kit/workspace.json") },
      { action: "update", path: join(dir, "ada/.git/info/exclude") },
      { action: "create", path: join(dir, "Dog.Walks/.coordination-kit/workspace.json") },
      { action: "update", path: join(dir, "Dog.Walks/.git/info/exclude") },
    ],
    join: `${prefix} session join PROJECT`,
    moved: null,
    next: [`${prefix} check`, `${prefix} session start ada dog-walks --harness HARNESS`],
    schema: 1,
  });
  const link = join(dir, "ada/.coordination-kit/workspace.json");
  expect(JSON.parse(readFileSync(link, "utf8"))).toEqual({ root: "../games", schema: 1 });
  expect(git(join(dir, "ada"), ["status", "--porcelain"])).toBe("?? docs/\n");
  expect(existsSync(join(root, ".coordination-kit/workspace.json"))).toBe(false);
  expect(read(".gitignore")).toBe(IGNORE);
  expect(existsSync(join(root, "package.json"))).toBe(false);
  // Init of the workspace refreshes the sections and keeps its projects.
  expect((await init()).json).toMatchObject({ projects: ["games", "ada", "dog-walks"], kit: null });
});

it("reports a keep file created in an existing work directory", async () => {
  const { add, dir, init, root } = repositories("games", "ada");
  await init();
  const keep = join(dir, "ada", "docs", "work", ".gitkeep");
  mkdirSync(dirname(keep), { recursive: true });
  const result = await add("ada");
  expect(result.code, result.err).toBe(EXIT_OK);
  expect(result.json.commit).toEqual([join(root, "coordination-kit.json"), keep]);
  expect(result.json.files).toContainEqual({ action: "create", path: keep });
  writeFileSync(keep, "mine\n");
  expect((await add("ada")).json).toMatchObject({ commit: [], duplicate: true, files: [] });
  expect(readFileSync(keep, "utf8")).toBe("mine\n");
});

it("refuses a non-regular keep entry without changing project files", async () => {
  const { add, dir, init, read } = repositories("games", "ada");
  await init();
  const keep = join(dir, "ada", "docs", "work", ".gitkeep");
  const target = join(dir, "target");
  mkdirSync(dirname(keep), { recursive: true });
  writeFileSync(target, "target\n");
  symlinkSync(target, keep);
  const before = read("coordination-kit.json");
  const exclude = join(dir, "ada", ".git", "info", "exclude");
  const excluded = readFileSync(exclude, "utf8");
  const result = await add("ada");
  expect(result.code).toBe(EXIT_REFUSED);
  expect(result.refusal?.error).toBe("path-conflict");
  expect(read("coordination-kit.json")).toBe(before);
  expect(readFileSync(exclude, "utf8")).toBe(excluded);
  expect(existsSync(join(dir, "ada", ".coordination-kit", "workspace.json"))).toBe(false);
  expect(lstatSync(keep).isSymbolicLink()).toBe(true);
  expect(readFileSync(target, "utf8")).toBe("target\n");
});

it("keeps what the user wrote, and gives the project of a single path the options", async () => {
  const { add, dir, json, write } = repositories("games", "ada", "bob");
  const written = {
    projects: { navigator: { name: "Ada", path: "../ada" } },
    launch: { mode: "bypass" },
    schema: 4,
  };
  write("coordination-kit.json", JSON.stringify(written));
  mkdirSync(join(dir, "bob/docs/roles"), { recursive: true });
  writeFileSync(join(dir, "bob/docs/roles/art.md"), "Draw.\n");
  const roles = ["--role", "tech", "--role", "art"];
  const { code, err } = await add(
    "bob",
    "--project",
    "chess",
    "--short",
    "ch",
    "--name",
    "B",
    ...roles,
  );
  expect(code, err).toBe(EXIT_OK);
  expect(json("coordination-kit.json")).toEqual({
    ...written,
    projects: {
      ...written.projects,
      chess: {
        roles: ["tech", "art"],
        defaultRole: "tech",
        instructionsRoot: "../bob/docs/roles",
        name: "B",
        path: "../bob",
        short: "ch",
      },
    },
  });
  const instructions = (address: string) =>
    readFileSync(join(dir, `bob/docs/roles/${address}.md`), "utf8");
  expect(instructions("tech")).toMatch(/^# chess\/tech\n/);
  expect(instructions("art")).toBe("Draw.\n");
});

it("refuses a project before it writes anything", async () => {
  const { add, cli, dir, init, read, write } = repositories("games", "ada", "other", "own");
  expect((await add("ada")).refusal).toEqual({
    error: "config-missing",
    reason: "coordination-kit.json does not exist; run init, or name the root with --workspace",
  });
  await init();
  const before = read("coordination-kit.json");
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  git(join(dir, "ada"), [...identity, "commit", "-q", "--allow-empty", "-m", "x"]);
  git(join(dir, "ada"), ["worktree", "add", "-q", join(dir, "linked")]);
  for (const path of ["ada/inner", "plain", "other/ada", "DO_NOT_PRINT"]) {
    mkdirSync(join(dir, path));
  }
  git(join(dir, "other/ada"), ["init", "-q"]);
  for (const path of ["none", "plain", "ada/inner", "linked", "DO_NOT_PRINT"]) {
    // eslint-disable-next-line no-await-in-loop
    const refusal = (await add(path)).refusal;
    expect(refusal).toEqual({
      error: "checkout-not-primary",
      reason: "PATH is not the top of a primary Git checkout: use the top of the primary checkout",
    });
    expect(refusal?.reason).not.toContain(join(dir, path));
    expect(refusal?.reason).not.toContain("DO_NOT_PRINT");
  }
  writeFileSync(join(dir, "own/coordination-kit.json"), "{}");
  const refused = async (error: string, reason: string, ...args: string[]) =>
    expect((await add(...args)).refusal).toEqual({ error, reason });
  await refused(
    "project-root-conflict",
    "the checkout belongs to another workspace: add --move to bring it over",
    "ada",
    "own",
  );
  expect((await add("games", "--name", "Games")).refusal?.error).toBe("init-config-conflict");
  await refused(
    "project-id-unavailable",
    "the project ID is already taken; add the project alone with --project ID and an unused ID",
    "ada",
    "other/ada",
  );
  for (const [args, reason] of [
    [["ada", "other", "--project", "x"], "need a single PATH"],
    [["ada", "--role", "review"], "--role ROLE: must list at least two roles"],
    [["ada", "--short", "games"], "--short SHORT: "],
    [[], "PATH"],
  ] as const) {
    // eslint-disable-next-line no-await-in-loop
    expect(await add(...args)).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining(reason),
    });
  }
  write(".gitignore", "/node_modules/");
  await refused("state-not-ignored", "add /.coordination-kit/ to .gitignore", "ada");
  write(".gitignore", IGNORE);
  expect(read("coordination-kit.json")).toBe(before);
  expect(readdirSync(join(dir, "ada"))).toEqual([".git", "inner"]);

  // A session of any project adds projects, and one that is not registered does not.
  expect((await add("ada")).code).toBe(EXIT_OK);
  const session = { CODEX_THREAD_ID: "00000000-0000-4000-8000-000000000001" };
  expect((await cli(session, "project", "add", "other")).refusal?.error).toBe("caller-unbound");
  await cli(session, "session", "join", "ada");
  expect((await cli(session, "project", "add", "other")).code).toBe(EXIT_OK);
});

it("leaves a project that it has as it is, and adds the others", async () => {
  const { add, init, json, read } = repositories("games", "ada", "bob");
  await init();
  await add("ada");
  const before = read("coordination-kit.json");
  const again = await add("ada", "games");
  expect(again.code, again.err).toBe(EXIT_OK);
  expect(again.json).toMatchObject({
    projects: [
      { project: "ada", duplicate: true },
      { project: "games", duplicate: true },
    ],
    duplicate: true,
    files: [],
    next: [],
  });
  expect(read("coordination-kit.json")).toBe(before);
  const { json: report } = await add("ada", "bob");
  expect(report).toMatchObject({
    projects: [
      { project: "ada", duplicate: true },
      { project: "bob", duplicate: false },
    ],
    duplicate: false,
  });
  expect(report.next[1]).toContain("session start bob --harness");
  expect(Object.keys(json("coordination-kit.json").projects)).toEqual(["games", "ada", "bob"]);
});

it("keeps a checkout in one workspace, which its confirmed link names", async () => {
  const { add, dir, init, json, read, root, write } = repositories("DO_NOT_PRINT", "ada", "other");
  await init("--project", "games");
  await add("ada");
  const other = join(dir, "other");
  writeFileSync(join(other, ".gitignore"), IGNORE);
  const at = (path: string, ...argv: string[]) =>
    runCli(dir, { HOME: dir, PATH: process.env.PATH }, ["--workspace", path, ...argv]);
  expect((await at(other, "init")).code).toBe(EXIT_OK);
  const ada = join(dir, "ada");
  const added = (await at(other, "project", "add", ada)).err;
  expect(added).toContain(
    "the checkout belongs to another workspace: add --move to bring it over (project-root-conflict)",
  );
  expect(added).not.toContain("DO_NOT_PRINT");
  expect(added).not.toContain(ada);
  const initialized = (await at(ada, "init")).err;
  expect(initialized).toContain(
    "the checkout belongs to another workspace: run project remove PROJECT there first (project-root-conflict)",
  );
  expect(initialized).not.toContain("DO_NOT_PRINT");
  expect(initialized).not.toContain(ada);

  // A workspace that cannot be read may still have the checkout.
  const config = read("coordination-kit.json");
  write("coordination-kit.json", "{");
  const unreadable = (await at(other, "project", "add", ada)).err;
  expect(unreadable).toContain("the linked workspace is invalid (/: invalid JSON)");
  expect(unreadable).toContain("restore the workspace and its coordination-kit.json");
  expect(unreadable).not.toContain("DO_NOT_PRINT");
  expect(unreadable).not.toContain(ada);
  // Without the project in its configuration, the link is stale, and the other workspace replaces
  // it.
  const { projects, ...rest } = JSON.parse(config);
  write("coordination-kit.json", JSON.stringify({ ...rest, projects: { games: projects.games } }));
  expect((await at(other, "project", "add", ada)).code).toBe(EXIT_OK);
  const link = join(ada, ".coordination-kit/workspace.json");
  expect(JSON.parse(readFileSync(link, "utf8"))).toEqual({ root: "../other", schema: 1 });

  // Init leaves out a checkout that another workspace has, and restores a missing link.
  write("coordination-kit.json", config);
  expect((await init()).json.unavailable).toEqual([
    { project: "ada", reason: "project-root-conflict" },
  ]);
  rmSync(link);
  expect((await init()).json).toMatchObject({
    checkouts: [{ link: null }, { link: { action: "create", path: link } }],
    unavailable: [],
  });
  expect(json("../ada/.coordination-kit/workspace.json").root).toBe(
    relative(join(dir, "ada"), root),
  );
});

it("finds the workspace of the project's checkout that a command runs in", async () => {
  const { add, dir, init, root, write } = repositories("games", "ada", "other");
  await init();
  await add("ada");
  const [ada, other] = [join(dir, "ada"), join(dir, "other")];
  const status = (cwd: string, env: NodeJS.ProcessEnv = {}, ...argv: string[]) =>
    runCli(cwd, { HOME: dir, PATH: process.env.PATH, ...env }, [
      ...argv,
      "--format=json",
      "status",
    ]);
  expect(await status(ada)).toMatchObject({ code: EXIT_OK, json: { workspace: root } });
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  git(ada, [...identity, "commit", "-q", "--allow-empty", "-m", "x"]);
  git(ada, ["worktree", "add", "-q", join(dir, "linked")]);
  expect(await status(join(dir, "linked"))).toMatchObject({
    code: EXIT_OK,
    json: { workspace: root },
  });

  expect(await status(join(ada, "docs"))).toMatchObject({
    code: EXIT_OK,
    json: { workspace: root },
  });

  // A checkout without a link is in no workspace, and a named folder must be one itself.
  expect(await status(other)).toMatchObject({
    code: EXIT_OK,
    json: { workspaces: [{ workspace: root }] },
  });
  for (const [cwd, env, argv, at] of [
    [ada, { COORDINATION_KIT_WORKSPACE: other }, [], other],
    [root, {}, ["--workspace", ada], ada],
  ] as const) {
    // eslint-disable-next-line no-await-in-loop
    const err = (await status(cwd, env, ...argv)).err;
    expect(err).toContain(
      "coordination-kit.json does not exist; run init, or name the root with --workspace",
    );
    expect(err).not.toContain(`${at}/coordination-kit.json`);
  }
  write("coordination-kit.json", "{");
  expect((await status(ada)).err).toContain('"error":"workspace-unknown"');
});

it("removes the link of a checkout with its last project", async () => {
  const { add, cli, dir, init, json, root, write } = repositories("games", "mono");
  await init();
  await add("mono");
  mkdirSync(join(dir, "mono/bob"));
  const config = json("coordination-kit.json");
  const projects = { ...config.projects, bob: { path: "../mono/bob" } };
  write("coordination-kit.json", JSON.stringify({ ...config, projects }));
  const link = join(dir, "mono/.coordination-kit/workspace.json");
  expect((await cli({}, "project", "remove", "mono")).json).toMatchObject({ removed: [] });
  expect(existsSync(link)).toBe(true);
  expect((await cli({}, "project", "remove", "bob")).json).toMatchObject({ removed: [link] });
  expect(existsSync(link)).toBe(false);
  // The checkout is free for a workspace of its own.
  writeFileSync(join(dir, "mono/.gitignore"), IGNORE);
  const at = ["--workspace", join(dir, "mono"), "init"];
  expect((await runCli(root, { HOME: dir, PATH: process.env.PATH }, at)).code).toBe(EXIT_OK);
});

it("reports a checkout whose link does not name the workspace, which init repairs", async () => {
  const { add, cli, dir, init, root } = repositories("games", "ada", "other");
  await init();
  await add("ada");
  const link = join(dir, "ada/.coordination-kit/workspace.json");
  const links = async () => {
    const { problems } = (await cli({}, "check", "ada")).json;
    return (problems as { code: string; message: string; path: string }[])
      .filter(({ path }) => path === ".coordination-kit/workspace.json")
      .map(({ code, message }) => [code, message]);
  };
  expect(await links()).toEqual([]);
  rmSync(link);
  const missing = "the checkout has no link to this workspace: run init";
  expect(await links()).toEqual([["link-invalid", missing]]);
  const other = join(dir, "other");
  writeFileSync(link, '{"root":"../other","schema":1}');
  const configure = (path: string) =>
    writeFileSync(
      join(other, "coordination-kit.json"),
      JSON.stringify({ projects: { x: { path } }, schema: 4 }),
    );
  configure(".");
  const stale = "the workspace link names a workspace that does not have this checkout: run init";
  expect(await links()).toEqual([["link-invalid", stale]]);
  configure("../ada");
  const both =
    "the checkout belongs to another workspace too: run project remove PROJECT in one workspace";
  expect(await links()).toEqual([["project-root-conflict", both]]);
  writeFileSync(join(other, "coordination-kit.json"), "{");
  const unknown = await links();
  expect(unknown).toEqual([
    [
      "workspace-unknown",
      expect.stringContaining("the linked workspace is invalid (/: invalid JSON)"),
    ],
  ]);
  expect(unknown[0]![1]).not.toContain(other);
  configure(".");
  expect((await init()).code).toBe(EXIT_OK);
  expect(await links()).toEqual([]);
  expect(JSON.parse(readFileSync(link, "utf8")).root).toBe(relative(join(dir, "ada"), root));
});

it("installs nothing where package.json does not name the kit", async () => {
  const { init, installed, installs, read, root, write } = repositories("games");
  expect((await init()).json).toMatchObject({ project: "games", kit: null });
  expect(existsSync(join(root, "package.json"))).toBe(false);
  write("package.json", '{"private":true}');
  installed("33.1.0");
  expect((await init()).json.kit).toBeNull();
  expect(read("package.json")).toBe('{"private":true}');
  expect(installs).toEqual([]);
});

it("upgrades the copy that package.json names, in place and once", async () => {
  const { file, init, installed, installs, json, read, write } = repositories("games");
  const dependencies = { zod: "1.0.0", [PACKAGE]: archive("33.1.0") };
  write("package.json", JSON.stringify({ name: "games", dependencies }, null, "\t"));
  chmodSync(file("package.json"), 0o600);
  installed("33.1.0");
  expect((await init()).json.kit).toEqual({
    files: [
      { action: "update", path: file("package.json") },
      { action: "create", path: file("package-lock.json") },
    ],
    from: "33.1.0",
    to: VERSION,
  });
  expect(json("package.json")).toEqual({
    dependencies: { [PACKAGE]: archive(VERSION), zod: "1.0.0" },
    name: "games",
  });
  expect(read("package.json")).toMatch(/^\{\n\t"name": "games",\n/);
  expect(lstatSync(file("package.json")).mode & 0o777).toBe(0o600);
  // The commands name the copy that the root pins, not the one that npx ran.
  const again = (await init()).json;
  expect(again.join).toContain(file(`node_modules/${PACKAGE}/dist/cli.js`));
  expect(again.kit).toBeNull();
  expect(installs).toEqual([VERSION]);
});

it("installs the version that package.json names when there is no copy", async () => {
  const { init, installs, name, ports, root } = repositories("games");
  name(archive(VERSION));
  const install = ports.install;
  const locks: boolean[][] = [];
  ports.install = () => {
    locks.push([
      lockHeld(join(root, ".coordination-kit", "init.lock")),
      lockHeld(join(root, ".coordination-kit", "launch", "lifecycle.lock")),
    ]);
    install();
  };
  expect((await init()).json.kit).toMatchObject({ from: null, to: VERSION });
  expect(installs).toEqual([VERSION]);
  expect(locks).toEqual([[true, false]]);
});

it("holds the init lock before the lifecycle lock during an upgrade", async () => {
  const { init, installed, json, name, ports, root, write } = repositories("games");
  await init();
  name(archive("33.1.0"));
  installed("33.1.0");
  const config = json("coordination-kit.json");
  write(
    "coordination-kit.json",
    JSON.stringify({ ...config, launch: { delivery: { managed: true } } }),
  );
  const initLock = join(root, ".coordination-kit", "init.lock");
  const lifecycleLock = join(root, ".coordination-kit", "launch", "lifecycle.lock");
  const observations: { at: string; init: boolean; lifecycle: boolean }[] = [];
  const observe = (at: string) => {
    observations.push({ at, init: lockHeld(initLock), lifecycle: lockHeld(lifecycleLock) });
  };
  ports.launch = {
    dk: () => {
      observe("status");
      return {
        status: 0,
        stdout: JSON.stringify({
          runner: { status: "not running", runnerLockHeld: false, identity: null },
          projects: [],
        }),
        stderr: "",
      };
    },
  };
  const install = ports.install;
  ports.install = () => {
    observe("install");
    install();
  };
  expect((await init()).code).toBe(EXIT_OK);
  expect(observations).toEqual([
    { at: "status", init: true, lifecycle: true },
    { at: "install", init: true, lifecycle: true },
  ]);
  expect(lockHeld(initLock)).toBe(false);
  expect(lockHeld(lifecycleLock)).toBe(false);
});

it("never downgrades the copy that the root names or has", async () => {
  const { file, init, installed, installs, name } = repositories("games");
  name(archive("35.0.0"));
  const refusal = (await init()).refusal;
  expect(refusal).toEqual({
    error: "kit-newer",
    reason:
      "package.json names a newer Coordination Kit version than the running copy: run npm ci first",
  });
  expect(refusal?.reason).not.toContain("35.0.0");
  expect(refusal?.reason).not.toContain(VERSION);
  expect(existsSync(file("coordination-kit.json"))).toBe(false);
  installed("35.0.0");
  expect((await init()).json.kit).toBeNull();
  expect(installs).toEqual([]);
});

it("upgrades from a session of the root, and not while the managed runner may run", async () => {
  const { cli, init, installed, installs, json, name, ports, read, write } = repositories("games");
  await init();
  const session = { CODEX_THREAD_ID: "00000000-0000-4000-8000-000000000001" };
  await cli(session, "session", "join", "games");
  name(archive("33.1.0"));
  installed("33.1.0");
  const config = json("coordination-kit.json");
  const managed = { ...config, launch: { delivery: { managed: true } } };
  write("coordination-kit.json", JSON.stringify(managed));
  ports.launch = { dk: () => ({ status: 1, stderr: "no answer", stdout: "" }) };
  const before = read("package.json");
  expect((await init()).refusal).toMatchObject({
    error: "runner-unknown",
    reason: expect.stringContaining("no answer"),
  });
  expect([installs, read("package.json")]).toEqual([[], before]);
  write("coordination-kit.json", JSON.stringify(config));
  ports.launch = {
    panes: () => {
      throw new Error("an upgrade does not look for sessions");
    },
  };
  expect((await init()).json.kit).toMatchObject({ from: "33.1.0", to: VERSION });
});

it("names every line that .gitignore lacks in one refusal, and never writes the file", async () => {
  const { file, init, installs, name, read, root, write } = repositories("games");
  const refused = async (lines: string) =>
    expect((await init()).refusal).toEqual({
      error: "state-not-ignored",
      reason: `add ${lines} to .gitignore`,
    });
  rmSync(file(".gitignore"));
  await refused("/.coordination-kit/");
  name(archive("33.1.0"));
  await refused("/.coordination-kit/ and /node_modules/");
  expect(readdirSync(root)).toEqual([".git", "package.json"]);
  write(".gitignore", "/.*-kit/");
  await refused("/node_modules/");
  expect(read(".gitignore")).toBe("/.*-kit/");
  expect(installs).toEqual([]);
});

it("refuses a root with an invalid package.json", async () => {
  const { init, root, write } = repositories("games");
  write("package.json", "{");
  expect((await init()).refusal?.error).toBe("config-invalid");
  expect(readdirSync(root)).toEqual([".git", ".gitignore", "package.json"]);
});

it("refuses package symlinks before writing or calling npm", async () => {
  for (const metadata of ["package.json", "package-lock.json"]) {
    const fixture = repositories("games");
    const target = fixture.file("target");
    fixture.write("target", "target\n");
    if (metadata === "package-lock.json") {
      fixture.name(archive("33.1.0"));
    }
    symlinkSync(target, fixture.file(metadata));
    const before = metadata === "package-lock.json" ? fixture.read("package.json") : null;
    // eslint-disable-next-line no-await-in-loop
    const result = await fixture.init();
    expect(result.code).toBe(EXIT_REFUSED);
    expect(result.refusal?.error).toBe("path-conflict");
    expect(fixture.installs).toEqual([]);
    expect(existsSync(fixture.file("coordination-kit.json"))).toBe(false);
    expect(existsSync(fixture.file(".coordination-kit"))).toBe(false);
    expect(lstatSync(fixture.file(metadata)).isSymbolicLink()).toBe(true);
    expect(fixture.read("target")).toBe("target\n");
    if (before !== null) {
      expect(fixture.read("package.json")).toBe(before);
    }
  }
});

it("restores package files over symlinks without changing their targets", async () => {
  const fixture = repositories("games");
  fixture.name(archive("33.1.0"));
  const path = fixture.file("package.json");
  const lock = fixture.file("package-lock.json");
  const target = fixture.file("target");
  const before = fixture.read("package.json");
  chmodSync(path, 0o600);
  fixture.write("package-lock.json", "original\n");
  chmodSync(lock, 0o640);
  fixture.write("target", "target\n");
  fixture.ports.install = () => {
    rmSync(path);
    symlinkSync(target, path);
    writeFileSync(lock, "broken\n");
    chmodSync(lock, 0o666);
    throw new Error("npm failed");
  };
  const result = await fixture.init();
  expect(result.code).toBe(EXIT_INVALID);
  expect(result.err).toContain("package.json and package-lock.json are as they were");
  expect(fixture.read("target")).toBe("target\n");
  expect(lstatSync(path).isFile()).toBe(true);
  expect(lstatSync(path).isSymbolicLink()).toBe(false);
  expect(fixture.read("package.json")).toBe(before);
  expect(lstatSync(path).mode & 0o777).toBe(0o600);
  expect(fixture.read("package-lock.json")).toBe("original\n");
  expect(lstatSync(lock).mode & 0o777).toBe(0o640);
  expect(existsSync(fixture.file("coordination-kit.json"))).toBe(false);
});

it("reports restoration failure instead of claiming package files were restored", async () => {
  const fixture = repositories("games");
  fixture.name(archive("33.1.0"));
  fixture.write("package-lock.json", "original\n");
  const path = fixture.file("package.json");
  const lock = fixture.file("package-lock.json");
  const before = fixture.read("package.json");
  chmodSync(path, 0o600);
  chmodSync(lock, 0o640);
  fixture.ports.install = () => {
    rmSync(lock);
    mkdirSync(lock);
    throw new Error("npm failed");
  };
  const result = await fixture.init();
  expect(result.code).toBe(EXIT_INVALID);
  expect(result.err).toContain("package restoration failed");
  expect(result.err).not.toContain("package.json and package-lock.json are as they were");
  expect(fixture.read("package.json")).toBe(before);
  expect(lstatSync(path).mode & 0o777).toBe(0o600);
  expect(lstatSync(lock).isDirectory()).toBe(true);
});

it("preserves package ownership during an update", async () => {
  const fixture = repositories("games");
  fixture.name(archive("33.1.0"));
  const path = fixture.file("package.json");
  const owner = ownerToPreserve(path);
  expect((await fixture.init()).code).toBe(EXIT_OK);
  expect(fileOwner(path)).toEqual(owner);
  const current = { uid: process.getuid?.(), gid: process.getgid?.() };
  if (current.uid !== undefined && current.gid !== undefined) {
    expect(fileOwner(fixture.file("package-lock.json"))).toEqual(current);
  }
});

it("preserves package ownership during restoration", async () => {
  const fixture = repositories("games");
  fixture.name(archive("33.1.0"));
  fixture.write("package-lock.json", "original\n");
  const path = fixture.file("package.json");
  const lock = fixture.file("package-lock.json");
  const packageOwner = ownerToPreserve(path);
  const lockOwner = ownerToPreserve(lock);
  fixture.ports.install = () => {
    writeFileSync(path, "broken\n");
    writeFileSync(lock, "broken\n");
    throw new Error("npm failed");
  };
  const result = await fixture.init();
  expect(result.code).toBe(EXIT_INVALID);
  expect(result.err).toContain("package.json and package-lock.json are as they were");
  expect(fileOwner(path)).toEqual(packageOwner);
  expect(fileOwner(lock)).toEqual(lockOwner);
  expect(existsSync(fixture.file("coordination-kit.json"))).toBe(false);
  expect(existsSync(fixture.file(".coordination-kit"))).toBe(true);
});

it("leaves package targets unchanged when ownership preservation fails", async () => {
  const fixture = repositories("games");
  fixture.name(archive("33.1.0"));
  fixture.write("package-lock.json", "original\n");
  const paths = [fixture.file("package.json"), fixture.file("package-lock.json")];
  const before = paths.map((path) => ({
    path,
    content: readFileSync(path),
    owner: fileOwner(path),
    mode: lstatSync(path).mode & 0o777,
  }));
  onTestFinished(() => {
    ownerFailure.error = null;
  });
  ownerFailure.error = new Error("ownership refused");
  const result = await fixture.init();
  expect(result.code).toBe(EXIT_INVALID);
  expect(result.err).toContain("ownership refused");
  expect(result.err).toContain("package restoration failed");
  expect(result.err).not.toContain("package.json and package-lock.json are as they were");
  expect(fixture.installs).toEqual([]);
  for (const state of before) {
    expect(readFileSync(state.path).equals(state.content)).toBe(true);
    expect(fileOwner(state.path)).toEqual(state.owner);
    expect(lstatSync(state.path).mode & 0o777).toBe(state.mode);
  }
  expect(existsSync(fixture.file("coordination-kit.json"))).toBe(false);
  expect(existsSync(fixture.file(".coordination-kit"))).toBe(true);
  expect(readdirSync(fixture.root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
});

it("distinguishes package read failures from invalid metadata", async () => {
  const nonregular = repositories("games");
  mkdirSync(nonregular.file("package.json"));
  const conflict = await nonregular.init();
  expect(conflict.code).toBe(EXIT_REFUSED);
  expect(conflict.refusal?.error).toBe("path-conflict");
  expect(nonregular.installs).toEqual([]);
  expect(existsSync(nonregular.file("coordination-kit.json"))).toBe(false);
  expect(existsSync(nonregular.file(".coordination-kit"))).toBe(false);

  const invalid = repositories("games");
  invalid.write("package.json", JSON.stringify({ dependencies: [] }));
  expect((await invalid.init()).refusal?.error).toBe("config-invalid");
  expect(invalid.installs).toEqual([]);

  if (process.getuid?.() === 0) {
    return;
  }
  const unreadable = repositories("games");
  unreadable.name(archive(VERSION));
  chmodSync(unreadable.file("package.json"), 0);
  const result = await (async () => {
    try {
      return await unreadable.init();
    } finally {
      chmodSync(unreadable.file("package.json"), 0o600);
    }
  })();
  expect(result.code).toBe(EXIT_INVALID);
  expect(result.refusal).toBeNull();
  expect(unreadable.installs).toEqual([]);
  expect(existsSync(unreadable.file("coordination-kit.json"))).toBe(false);
  expect(existsSync(unreadable.file(".coordination-kit"))).toBe(false);
});

it("leaves the files of the root as they were when npm fails", async () => {
  const { file, init, name, ports, read, root } = repositories("games");
  name(archive("33.1.0"));
  const before = read("package.json");
  ports.install = () => {
    writeFileSync(file("package-lock.json"), "broken");
    throw new Error("npm install failed with exit 1; its message is above");
  };
  expect(await init()).toMatchObject({
    code: EXIT_INVALID,
    err: expect.stringContaining("package.json and package-lock.json are as they were"),
  });
  expect(readdirSync(root)).toEqual([".coordination-kit", ".git", ".gitignore", "package.json"]);
  expect(read("package.json")).toBe(before);
});

it("derives short names of at most eight characters that tell the projects apart", () => {
  const none = new Set<string>();
  expect(shortName("ada", none, [])).toBe("ada");
  expect(shortName("workspace-tools", none, [])).toBe("workspac");
  expect(shortName("archie-dog-walks", none, [])).toBe("archie");
  expect(shortName("workspace-tools", new Set(["workspac", "workspa2"]), [])).toBe("workspa3");
  const ids = ["pi-workspace", "pi-roam-context-autocompact", "pi-roam-llama-cpp"];
  const others = (id: string) => ids.filter((other) => other !== id);
  expect(ids.map((id) => shortName(id, none, others(id)))).toEqual([
    "workspac",
    "context",
    "llama",
  ]);
  expect(shortName("delivery-kit", none, ["delivery-kit-old"])).toBe("delivery");
});

it("refuses to upgrade beside a Delivery Kit that the release does not accept", async () => {
  const { file, init, installed, installs, name, read, write } = repositories("games");
  name(archive("33.1.0"));
  installed("33.1.0");
  const deliveryKit = (version: string) =>
    write(
      "node_modules/@andornaut/delivery-kit/package.json",
      JSON.stringify({ name: "@andornaut/delivery-kit", version }),
    );
  deliveryKit("0.1.0");
  const before = read("package.json");
  const { refusal } = await init();
  expect(refusal?.error).toBe("kit-unsupported");
  expect(refusal?.reason).toContain(`Coordination Kit ${VERSION}: version 0.1.0 is outside`);
  expect(refusal?.reason).toContain(
    "--ignore-scripts COORDINATION_KIT_URL DELIVERY_KIT_URL, then init",
  );
  expect([installs, read("package.json")]).toEqual([[], before]);
  expect(existsSync(file("coordination-kit.json"))).toBe(false);
  // Both installed together, as the refusal says.
  name(archive(VERSION));
  installed(VERSION);
  deliveryKit("0.37.0");
  expect((await init()).json.kit).toBeNull();
});

it("refuses a Delivery Kit that its install brings, and restores package.json", async () => {
  const { init, name, ports, read, write } = repositories("games");
  name(archive(VERSION));
  const { install } = ports;
  ports.install = () => {
    install();
    write(
      "node_modules/@andornaut/delivery-kit/package.json",
      JSON.stringify({ name: "@andornaut/delivery-kit", version: "0.1.0" }),
    );
  };
  const before = read("package.json");
  expect((await init()).refusal?.error).toBe("kit-unsupported");
  expect(read("package.json")).toBe(before);
  // The copies stay in node_modules, so a repeat installs nothing and refuses too.
  expect((await init()).refusal?.error).toBe("kit-unsupported");
});
