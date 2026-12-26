import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { main } from "../../cli.ts";
import {
  EXIT_INVALID,
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_USAGE,
  type Handler,
} from "../../core/cli/io.ts";
import { systemGit } from "../../core/git.ts";
import type { SystemPorts } from "../../launch/index.ts";
import { shortName } from "./apps.ts";
import { initWith } from "./init.ts";

const git = systemGit({});
const VERSION = "34.0.0";
const IGNORE = "/node_modules/\n/.*-kit/\n";
const archive = (version: string) =>
  `https://github.com/andornaut/coordination-kit/releases/download/v${version}/` +
  `coordination-kit-${version}.tgz`;
const PACKAGE = "@andornaut/coordination-kit";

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
    const refusal = code === EXIT_REFUSED ? (JSON.parse(err) as { error: string }) : null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { code, err, json: (out === "" ? null : JSON.parse(out)) as any, refusal };
  };
  return {
    cli: (env: NodeJS.ProcessEnv, ...args: string[]) =>
      run((io) => main(io, ["--root", root, "--format=json", ...args]), [], env),
    dir,
    file,
    init: (...args: string[]) => run((io, at, argv) => initWith(ports)(io, at, argv), args),
    installed,
    installs,
    json: (name: string) => JSON.parse(read(name)),
    ports,
    read,
    root,
    write,
  };
}

it("sets up an empty repository as a workspace, and a repeat changes nothing", async () => {
  const { dir, file, init, installs, json, read, root } = repositories("games", "ada", "Dog.Walks");
  const first = await init("ada", "Dog.Walks");
  expect(first.code, first.err).toBe(EXIT_OK);
  expect(json("coordination-kit.json")).toEqual({
    apps: { ada: { path: "../ada" }, "dog-walks": { path: "../Dog.Walks", short: "dog" } },
    launch: {},
    schema: 3,
  });
  expect(read(".gitignore")).toBe(IGNORE);
  expect(json("package.json")).toEqual({
    devDependencies: { [PACKAGE]: archive(VERSION) },
    private: true,
  });
  expect(existsSync(join(dir, "ada/docs/work/.gitkeep"))).toBe(true);
  // The sections name the copy that the root pins, not the one that npx ran.
  const prefix = `node ${file(`node_modules/${PACKAGE}/dist/cli.js`)} --root ${root}`;
  expect(readFileSync(join(dir, "ada/AGENTS.md"), "utf8")).toContain(`\`${prefix} COMMAND\``);
  expect(first.json).toMatchObject({
    apps: ["ada", "dog-walks"],
    changes: [
      { action: "added", app: "ada", path: join(dir, "ada") },
      { action: "added", app: "dog-walks", path: join(dir, "Dog.Walks") },
    ],
    duplicate: false,
    kit: { from: null, next: null, to: VERSION },
    next: [`${prefix} check`, `${prefix} crew start --harness HARNESS`],
  });
  const again = await init("ada", "Dog.Walks");
  expect(again.json).toMatchObject({
    changes: [{ action: "unchanged" }, { action: "unchanged" }],
    duplicate: true,
    files: [],
    kit: null,
    next: [`${prefix} check`],
  });
  expect(installs).toEqual([VERSION]);
});

it("adds another app and keeps what the user wrote", async () => {
  const { dir, init, json, read, write } = repositories("games", "ada", "bob");
  const written = {
    apps: { navigator: { name: "Ada", path: "../ada" } },
    launch: { mode: "bypass" },
    schema: 3,
  };
  write("coordination-kit.json", JSON.stringify(written));
  write(".gitignore", "node_modules\n.*-kit");
  const { json: report } = await init("ada", "bob", "games");
  expect(json("coordination-kit.json")).toEqual({
    ...written,
    apps: { ...written.apps, bob: { path: "../bob" }, games: { path: "." } },
  });
  expect(report.changes.map(({ action, app }: Record<string, string>) => [app, action])).toEqual([
    ["navigator", "unchanged"],
    ["bob", "added"],
    ["games", "added"],
  ]);
  expect(read(".gitignore")).toBe("node_modules\n.*-kit");
  expect(existsSync(join(dir, "ada/docs"))).toBe(false);
});

it("lets a single project start sessions with its own path, and names its app with the options", async () => {
  const { init, json } = repositories("games");
  const first = await init("games", "--app", "chess", "--short", "ch", "--name", "Chess");
  expect(first.code, first.err).toBe(EXIT_OK);
  const config = {
    apps: { chess: { name: "Chess", path: ".", short: "ch" } },
    launch: {},
    schema: 3,
  };
  expect(json("coordination-kit.json")).toEqual(config);
  expect((await init()).json).toMatchObject({ app: "chess", duplicate: true });
  expect((await init("games", "--app", "other")).refusal?.error).toBe("init-config-conflict");
  expect(json("coordination-kit.json")).toEqual(config);
});

it("gives an app its crews, each with instructions in the app's checkout", async () => {
  const { cli, dir, init, json } = repositories("games", "ada", "bob");
  const instructions = (app: string, crew: string) => join(dir, app, `docs/crews/${crew}.md`);
  const crews = (app: string, ...names: string[]) =>
    init(app, ...names.flatMap((name) => ["--crew", name]));
  expect((await crews("ada", "tech", "art")).code).toBe(EXIT_OK);
  expect(json("coordination-kit.json").apps.ada).toEqual({
    crews: ["tech", "art"],
    defaultCrew: "tech",
    instructionsRoot: "../ada/docs/crews",
    path: "../ada",
  });
  expect(readFileSync(instructions("ada", "art"), "utf8")).toMatch(/^# ada\/art\n/);
  writeFileSync(instructions("ada", "art"), "Draw.\n");
  expect((await crews("ada", "tech", "art")).json.files).toEqual([]);
  expect(readFileSync(instructions("ada", "art"), "utf8")).toBe("Draw.\n");

  // An app with one crew keeps it, and its sessions, as main.
  await init("bob");
  const session = { CODEX_THREAD_ID: "00000000-0000-4000-8000-000000000001" };
  expect((await cli(session, "crew", "join", "bob")).code).toBe(EXIT_OK);
  expect((await crews("bob", "main")).json.changes[0].action).toBe("unchanged");
  const added = await crews("bob", "review", "test");
  expect(added.json, added.err).toMatchObject({ changes: [{ action: "crews-added" }] });
  expect(json("coordination-kit.json").apps.bob).toEqual({
    crews: ["main", "review", "test"],
    defaultCrew: "main",
    instructionsRoot: "../bob/docs/crews",
    path: "../bob",
  });
  expect(existsSync(instructions("bob", "main"))).toBe(true);
  const { json: listed } = await cli({}, "crew", "list", "bob");
  expect(listed.crews[0]).toMatchObject({ address: "bob/main", sessions: [{ name: "bob" }] });
});

it("refuses before it writes anything", async () => {
  const { dir, file, init, installs, root, write } = repositories("games", "ada", "other");
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  git(join(dir, "ada"), [...identity, "commit", "-q", "--allow-empty", "-m", "x"]);
  git(join(dir, "ada"), ["worktree", "add", "-q", join(dir, "linked")]);
  for (const path of ["ada/inner", "plain", "other/ada"]) {
    mkdirSync(join(dir, path));
  }
  git(join(dir, "other/ada"), ["init", "-q"]);
  for (const path of ["none", "plain", "ada/inner", "linked"]) {
    // eslint-disable-next-line no-await-in-loop
    expect((await init(path)).refusal).toEqual({
      error: "checkout-not-primary",
      reason: `${join(dir, path)} is not the top of a primary Git checkout`,
    });
  }
  expect((await init("ada", "other/ada")).refusal).toMatchObject({
    error: "app-id-unavailable",
    reason: expect.stringContaining("app ID ada is taken; run init for it alone with --app ID"),
  });
  expect(await init("ada", "other", "--app", "x")).toMatchObject({
    code: EXIT_USAGE,
    err: expect.stringContaining("need a single PATH"),
  });
  expect(await init("ada", "--crew", "review")).toMatchObject({
    code: EXIT_USAGE,
    err: expect.stringContaining("--crew CREW: must list at least two crews"),
  });
  for (const [name, content] of [
    ["coordination-kit.json", '{"schema":2,"apps":{}}'],
    ["coordination-kit.json", "{"],
    ["package.json", "{"],
  ] as const) {
    write(name, content);
    // eslint-disable-next-line no-await-in-loop
    expect((await init("ada")).refusal?.error).toBe("config-invalid");
    rmSync(file(name));
  }
  expect(readdirSync(root)).toEqual([".git", ".gitignore"]);
  expect(installs).toEqual([]);
});

it("names every line that .gitignore lacks in one refusal, and never writes the file", async () => {
  const { file, init, installed, installs, read, root, write } = repositories("games", "ada");
  const refused = async (lines: string, ...args: string[]) =>
    expect((await init(...args)).refusal).toEqual({
      error: "state-not-ignored",
      reason: `add ${lines} to .gitignore`,
    });
  rmSync(file(".gitignore"));
  await refused("/.coordination-kit/ and /node_modules/", "ada");
  expect(readdirSync(root)).toEqual([".git"]);
  write(".gitignore", "/.*-kit/");
  await refused("/node_modules/", "ada");
  write(".gitignore", "/node_modules/");
  await refused("/.coordination-kit/", "ada");
  expect(readdirSync(root)).toEqual([".git", ".gitignore"]);
  expect(read(".gitignore")).toBe("/node_modules/");

  // Without an installation, node_modules is not init's concern; an upgrade makes it one.
  write(".gitignore", "/.*-kit/");
  expect((await init()).code).toBe(EXIT_OK);
  installed("33.1.0");
  await refused("/node_modules/");
  expect(installs).toEqual([]);
  expect(read(".gitignore")).toBe("/.*-kit/");
});

it("refuses a root that still has Workspace Kit", async () => {
  const { init, write } = repositories("games");
  write("package.json", '{"dependencies":{"@andornaut/workspace-kit":"12.2.0"}}');
  for (const paths of [[], ["games"]]) {
    // eslint-disable-next-line no-await-in-loop
    expect((await init(...paths)).refusal).toMatchObject({
      error: "workspace-kit-merged",
      reason: expect.stringContaining("remove @andornaut/workspace-kit from package.json"),
    });
  }
});

it("installs nothing in a project that starts no sessions, and upgrades its older copy", async () => {
  const { init, installed, installs, json } = repositories("games");
  expect((await init()).json).toMatchObject({ kit: null });
  expect(installs).toEqual([]);
  installed("33.1.0");
  const { json: report } = await init();
  expect(report.kit).toMatchObject({ from: "33.1.0", next: null, to: VERSION });
  expect(json("package.json").devDependencies).toEqual({ [PACKAGE]: archive(VERSION) });
  expect((await init()).json.kit).toBeNull();
});

it("keeps the place and format of the package.json entry it upgrades", async () => {
  const { init, installs, json, read, write } = repositories("games", "ada");
  const dependencies = { zod: "1.0.0", [PACKAGE]: archive("33.1.0") };
  write("package.json", JSON.stringify({ name: "games", dependencies }, null, "\t"));
  expect((await init("ada")).json.kit).toMatchObject({ from: "33.1.0", to: VERSION });
  expect(json("package.json")).toEqual({
    dependencies: { [PACKAGE]: archive(VERSION), zod: "1.0.0" },
    name: "games",
  });
  expect(read("package.json")).toMatch(/^\{\n\t"name": "games",\n/);
  expect(installs).toEqual([VERSION]);
});

it("never downgrades the copy that the root names or has", async () => {
  const { file, init, installed, installs, write } = repositories("games", "ada");
  write("package.json", JSON.stringify({ devDependencies: { [PACKAGE]: archive("35.0.0") } }));
  expect((await init("ada")).refusal?.error).toBe("kit-newer");
  expect(existsSync(file("coordination-kit.json"))).toBe(false);
  installed("35.0.0");
  expect((await init("ada")).json.kit).toBeNull();
  expect(installs).toEqual([]);
});

it("refuses an upgrade when it cannot tell whether the root's sessions run", async () => {
  const { cli, init, installed, installs, ports, read } = repositories("games", "ada");
  await init("ada");
  await cli({ CODEX_THREAD_ID: "00000000-0000-4000-8000-000000000001" }, "crew", "join", "ada");
  installed("33.1.0");
  installs.length = 0;
  const before = read("package.json");
  ports.launch = {
    panes: () => {
      throw new Error("no answer from tmux");
    },
    processes: () => [],
  };
  expect((await init()).refusal).toEqual({
    error: "running-unknown",
    reason: "cannot tell whether sessions run: no answer from tmux",
  });
  expect([installs, read("package.json")]).toEqual([[], before]);
  ports.launch = { panes: () => [], processes: () => [] };
  const { json } = await init();
  expect(json.kit).toMatchObject({ from: "33.1.0", to: VERSION });
  expect(json.kit.next).toMatch(/ crew start$/);
});

it("leaves the files of the root as they were when npm fails", async () => {
  const { file, init, ports, root, write } = repositories("games", "ada");
  ports.install = () => {
    writeFileSync(file("package-lock.json"), "broken");
    throw new Error("npm install failed with exit 1; its message is above");
  };
  expect(await init("ada")).toMatchObject({
    code: EXIT_INVALID,
    err: expect.stringContaining("package.json and package-lock.json are as they were"),
  });
  expect(readdirSync(root)).toEqual([".git", ".gitignore"]);
  write("package.json", '{"private":true, "name":"games"}');
  await init("ada");
  expect(readFileSync(file("package.json"), "utf8")).toBe('{"private":true, "name":"games"}');
});

it("derives short names of at most eight characters that tell the apps apart", () => {
  const none = new Set<string>();
  expect(shortName("ada", none, [])).toBe("ada");
  expect(shortName("workspace-kit", none, [])).toBe("workspac");
  expect(shortName("archie-dog-walks", none, [])).toBe("archie");
  expect(shortName("workspace-kit", new Set(["workspac", "workspa2"]), [])).toBe("workspa3");
  const ids = ["pi-workspace", "pi-roam-context-autocompact", "pi-roam-llama-cpp"];
  const others = (id: string) => ids.filter((other) => other !== id);
  expect(ids.map((id) => shortName(id, none, others(id)))).toEqual([
    "workspac",
    "context",
    "llama",
  ]);
  expect(shortName("delivery-kit", none, ["delivery-kit-old"])).toBe("delivery");
});
