import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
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
import { join } from "node:path";

import { test, type TestContext, vi } from "vitest";

import workspacePackage from "../../package.json" with { type: "json" };
import { runInit, shortName } from "./init.ts";
import { Refusal } from "./refusal.ts";
import { command } from "./testing/command.ts";
import { coordinationKit, crew } from "./testing/coordinationKit.ts";
import { installKit } from "./testing/installedKit.ts";
import { codes } from "./testing/workspace.ts";
import type { Ports } from "./types.ts";

const init = command(runInit, "init");

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    stdio: "ignore",
  });
}

/** Empty Git repositories NAMES beside each other, and `init` in the first one. */
function repositories(t: TestContext, ...names: string[]) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "workspace-kit-init-")));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of names) {
    mkdirSync(join(dir, name));
    git(join(dir, name), "init", "-q");
  }
  const root = join(dir, names[0]!);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const client of ["claude", "vibe"]) {
    writeFileSync(join(bin, client), "");
    chmodSync(join(bin, client), 0o755);
  }
  const installs: string[][] = [];
  const problems: { code: string; message: string }[] = [];
  const warnings: { code: string; message: string }[] = [];
  let report: any;
  const ports: Ports = {
    env: { PATH: bin, COORDINATION_KIT_ROOT: "/another/workspace" },
    ck: coordinationKit({
      revision: 1,
      root,
      crews: [crew("ada", { cwd: join(dir, "ada") })],
      problems,
      warnings,
    }),
    installKits: (at) => {
      const { dependencies, devDependencies } = JSON.parse(
        readFileSync(join(at, "package.json"), "utf8"),
      );
      const archives = (Object.values({ ...dependencies, ...devDependencies }) as string[]).filter(
        (spec) => spec.endsWith(".tgz"),
      );
      installs.push(archives);
      for (const kit of ["coordination-kit", "delivery-kit", "workspace-kit"]) {
        const version = archives
          .map((url) => new RegExp(`/${kit}-([\\d.]+)\\.tgz$`).exec(url)?.[1])
          .find(Boolean);
        if (version || !existsSync(join(at, "node_modules/@andornaut", kit))) {
          installKit(at, kit, version);
        }
      }
    },
    output: (text) => (report = JSON.parse(text)),
  };
  const run = (...apps: string[]) => ({
    code: init(ports, [...apps.flatMap((name) => ["--app", join(dir, name)]), "--root", root]),
    report,
  });
  const withCrews = (name: string, ...crews: string[]) => ({
    code: init(ports, [
      ...["--app", join(dir, name), ...crews.flatMap((crew) => ["--crew", crew])],
      ...["--root", root],
    ]),
    report,
  });
  const text = (name: string) => readFileSync(join(root, name), "utf8");
  const refusal = (...apps: string[]): string => {
    try {
      run(...apps);
    } catch (error) {
      assert.ok(error instanceof Refusal, String(error));
      return `${error.code}: ${error.message.replaceAll(dir, "")}`;
    }
    return "accepted";
  };
  return {
    dir,
    installs,
    json: (name: string) => JSON.parse(text(name)),
    ports,
    problems,
    warnings,
    refusal,
    root,
    run,
    text,
    withCrews,
  };
}

test("init sets up an empty repository, and a repeat changes nothing", (t) => {
  const { dir, installs, json, root, run, text } = repositories(t, "games", "ada", "Dog.Walks");
  const { code, report } = run("ada", "Dog.Walks");
  assert.equal(code, 0, JSON.stringify(report.problems));
  // The kits have the shape of check's report.
  assert.equal(report.schema, 3);
  assert.deepEqual(Object.keys(report.kits.installed).sort(), [
    "coordinationKit",
    "deliveryKit",
    "workspaceKit",
  ]);
  assert.deepEqual(json("coordination-kit.json"), {
    schema: 3,
    apps: { ada: { path: "../ada" }, "dog-walks": { short: "dog", path: "../Dog.Walks" } },
  });
  assert.deepEqual(json("workspace-kit.json"), { schema: 7 });
  assert.equal(text(".gitignore"), "/node_modules/\n/.*-kit/\n");
  assert.equal(json("package.json").private, true);
  assert.ok(existsSync(join(dir, "ada/docs/work/.gitkeep")));
  // The archives are the tested ones. Delivery Kit is an add-on that init leaves out.
  assert.equal(installs.length, 1);
  const { devDependencies, version } = workspacePackage;
  assert.equal(installs[0]!.length, 2);
  assert.equal(installs[0]![0], devDependencies["@andornaut/coordination-kit"]);
  assert.ok(installs[0]![1]!.endsWith(`/v${version}/workspace-kit-${version}.tgz`));
  assert.deepEqual(
    report.next,
    ["claude", "vibe"].map(
      (name) =>
        `npm --prefix '${root}' exec -- workspace-kit start --harness ${name} --root '${root}'`,
    ),
  );
  const again = run("ada", "Dog.Walks").report;
  assert.deepEqual(again.changed, []);
  assert.deepEqual(
    again.apps.map(({ action }: any) => action),
    ["unchanged", "unchanged"],
  );
  assert.equal(installs.length, 1);
});

test("another app is added, and what the user wrote is kept", (t) => {
  const { dir, installs, json, root, run, text } = repositories(t, "games", "ada", "bob");
  const written = { schema: 3, apps: { navigator: { name: "Ada", path: "../ada" } }, review: {} };
  writeFileSync(join(root, "coordination-kit.json"), JSON.stringify(written));
  writeFileSync(join(root, "workspace-kit.json"), '{"schema":6,"tmuxSessionSuffix":"games"}');
  writeFileSync(join(root, ".gitignore"), "/dist/\n/node_modules/");
  const names = { "@andornaut/workspace-kit": "x" };
  writeFileSync(join(root, "package.json"), JSON.stringify({ devDependencies: names }));
  const { report } = run("ada", "bob", "games");
  assert.deepEqual(json("coordination-kit.json"), {
    ...written,
    apps: { ...written.apps, bob: { path: "../bob" }, games: { path: "." } },
  });
  assert.deepEqual(
    report.apps.map(({ action, id }: any) => [id, action]),
    [
      ["navigator", "unchanged"],
      ["bob", "added"],
      ["games", "added"],
    ],
  );
  assert.equal(text("workspace-kit.json"), '{"schema":6,"tmuxSessionSuffix":"games"}');
  assert.equal(text(".gitignore"), "/dist/\n/node_modules/\n/.*-kit/\n");
  // A kit that package.json names keeps its version.
  assert.deepEqual(
    installs.map((urls) => urls.map((url) => url.split("/")[4])),
    [["coordination-kit"]],
  );
  assert.ok(!existsSync(join(dir, "ada/docs")), "a registered app is left alone");
});

test("--crew gives an app its crews, each with instructions in the app's checkout", (t) => {
  const { dir, json, root, run, withCrews } = repositories(t, "games", "ada", "bob");
  const instructions = (app: string, crew: string) => join(dir, app, `docs/crews/${crew}.md`);
  const { code, report } = withCrews("ada", "tech", "art");
  assert.equal(code, 0, JSON.stringify(report.problems));
  const ada = {
    path: "../ada",
    crews: ["tech", "art"],
    defaultCrew: "tech",
    instructionsRoot: "../ada/docs/crews",
  };
  assert.deepEqual(json("coordination-kit.json").apps, { ada });
  assert.match(readFileSync(instructions("ada", "art"), "utf8"), /^# art\n/);
  assert.ok(report.changed.includes(instructions("ada", "tech")));
  // What the user wrote stays, and a repeat changes nothing.
  writeFileSync(instructions("ada", "art"), "Draw.\n");
  assert.deepEqual(withCrews("ada", "tech", "art").report.changed, []);
  assert.equal(readFileSync(instructions("ada", "art"), "utf8"), "Draw.\n");

  // An app with one crew keeps it as main.
  run("bob");
  assert.equal(withCrews("bob", "main").report.apps[0].action, "unchanged");
  const added = withCrews("bob", "main", "review").report;
  assert.equal(added.apps[0].action, "crews-added");
  assert.deepEqual(json("coordination-kit.json").apps.bob, {
    path: "../bob",
    instructionsRoot: "../bob/docs/crews",
    crews: ["main", "review"],
    defaultCrew: "main",
  });
  assert.deepEqual(added.changed, [
    join(root, "coordination-kit.json"),
    instructions("bob", "main"),
    instructions("bob", "review"),
  ]);
  assert.throws(() => withCrews("games", "review"), { code: "crew-alone" });
});

test("init refuses before it writes anything", (t) => {
  const { dir, installs, refusal, root } = repositories(t, "games", "ada", "other");
  git(join(dir, "ada"), "commit", "-q", "--allow-empty", "-m", "x");
  git(join(dir, "ada"), "worktree", "add", "-q", join(dir, "linked"));
  mkdirSync(join(dir, "ada/inner"));
  mkdirSync(join(dir, "plain"));
  mkdirSync(join(dir, "other/ada"));
  git(join(dir, "other/ada"), "init", "-q");
  assert.match(refusal("none"), /^checkout-not-primary: \/none: not a directory/);
  assert.match(refusal("plain"), /not a Git checkout: .*not a git repository/);
  assert.match(refusal("ada/inner"), /not the top of its Git checkout, which is \/ada/);
  assert.match(refusal("linked"), /a linked worktree/);
  assert.match(refusal("ada", "other/ada"), /^app-id-unavailable: .*app ID ada is taken/);
  vi.stubEnv("PATH", join(dir, "bin"));
  try {
    assert.match(refusal("ada"), /^checkout-not-primary: .*: git is not installed or not on PATH$/);
  } finally {
    vi.unstubAllEnvs();
  }
  assert.ok(!existsSync(join(root, ".gitignore")));
  for (const [name, content] of [
    ["coordination-kit.json", '{"schema":2,"apps":{}}'],
    ["coordination-kit.json", "{"],
    ["workspace-kit.json", "[]"],
    ["package.json", "{"],
  ] as const) {
    writeFileSync(join(root, name), content);
    assert.match(refusal("ada"), new RegExp(`^config-invalid: /games/${name}: `));
    assert.equal(readFileSync(join(root, name), "utf8"), content);
    rmSync(join(root, name));
  }
  installKit(root, "coordination-kit", "34.0.0", 5);
  assert.match(refusal("ada"), /^kit-unsupported: .*34\.0\.0 has interface 5/);
  assert.ok(!existsSync(join(root, ".gitignore")));
  assert.deepEqual(installs, []);
});

const CK = workspacePackage.devDependencies["@andornaut/coordination-kit"];
const WK = workspacePackage.version;
const ckVersion = /-([\d.]+)\.tgz$/.exec(CK)![1]!;

/** A root with the app ada and older kits, whose package.json is not the one that npm would write. */
function olderRoot(t: TestContext, coordination = "31.0.0", workspace = "10.4.0") {
  const world = repositories(t, "games", "ada");
  const { root, run } = world;
  run("ada");
  world.installs.length = 0;
  writeFileSync(join(root, "package.json"), '{"private":true, "name":"games"}');
  writeFileSync(join(root, "package-lock.json"), "{}");
  installKit(root, "coordination-kit", coordination, 3);
  const cli = installKit(root, "workspace-kit", workspace);
  /** Let the installed Workspace Kit run SCRIPT. */
  const installed = (script: string) => writeFileSync(cli, script);
  /** Let its status report the session STATES and the delivery runner RUNNER, and exit 1. */
  const status = (
    states: string[],
    runner: object = { status: "not configured" },
    managed = false,
  ) =>
    installed(
      `console.log(${JSON.stringify(
        JSON.stringify({
          delivery: { managed, runner },
          sessions: states.map((state, index) => ({ name: `ada-${index}`, state })),
        }),
      )}); process.exitCode = 1;`,
    );
  status([]);
  return { ...world, installed, status };
}

test("init upgrades older kits to its own release, with and without --app", (t) => {
  for (const apps of [["ada"], []]) {
    const { installs, json, ports, root, run } = olderRoot(t);
    const { installKits } = ports;
    ports.installKits = (...args) => {
      const lock = join(root, ".workspace-kit/workspace-lifecycle.lock");
      assert.equal(spawnSync("flock", ["--nonblock", lock, "true"]).status, 1, "no start can run");
      installKits!(...args);
    };
    const { code, report } = run(...apps);
    assert.equal(code, 0, JSON.stringify(report.problems));
    assert.deepEqual(
      installs.map((urls) => urls.map((url) => url.split("/").at(-1))),
      [[`coordination-kit-${ckVersion}.tgz`, `workspace-kit-${WK}.tgz`]],
    );
    assert.deepEqual(report.upgraded, [
      { kit: "coordination-kit", from: "31.0.0", to: ckVersion },
      { kit: "workspace-kit", from: "10.4.0", to: WK },
    ]);
    assert.equal(report.kits.installed.workspaceKit, WK);
    assert.deepEqual(report.changed, [join(root, "package.json"), join(root, "package-lock.json")]);
    // The sessions exist, so no harness is named.
    assert.deepEqual(report.next, [
      `npm --prefix '${root}' exec -- workspace-kit start --root '${root}'`,
    ]);
    assert.deepEqual(json("workspace-kit.json"), { schema: 7 });
    const again = run().report;
    assert.deepEqual([again.upgraded, again.changed, installs.length], [[], [], 1]);
  }
});

test("an upgrade that also adds an app names the start of its sessions", (t) => {
  const { dir, run } = olderRoot(t);
  mkdirSync(join(dir, "bob"));
  git(join(dir, "bob"), "init", "-q");
  const { next } = run("bob").report;
  assert.deepEqual(
    next.map((command: string) => /kit (start.*) --root/.exec(command)![1]),
    ["start", "start --harness claude", "start --harness vibe"],
  );
});

test("a kit that only package.json names is upgraded from the version that it names", (t) => {
  const { installs, json, root, run, text } = olderRoot(t);
  rmSync(join(root, "node_modules"), { recursive: true });
  const old = (kit: string, version: string) =>
    `https://github.com/andornaut/${kit}/releases/download/v${version}/${kit}-${version}.tgz`;
  const devDependencies = {
    "@andornaut/coordination-kit": old("coordination-kit", "31.0.0"),
  };
  const dependencies = { zod: "1.0.0", "@andornaut/workspace-kit": "10.4.0" };
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "games", dependencies, devDependencies }, null, "\t"),
  );
  const { report } = run();
  assert.deepEqual(
    report.upgraded.map(({ from }: any) => from),
    ["31.0.0", "10.4.0"],
  );
  assert.equal(installs[0]!.length, 2);
  // An entry stays in the field that has it, and the file keeps its other content.
  const written = json("package.json");
  assert.deepEqual(written.dependencies, {
    "@andornaut/workspace-kit": installs[0]![0],
    zod: "1.0.0",
  });
  assert.deepEqual(Object.keys(written.devDependencies), ["@andornaut/coordination-kit"]);
  assert.match(text("package.json"), /^\{\n\t"name": "games",\n/);
});

test("init never downgrades a kit, and leaves Delivery Kit to npm", (t) => {
  const { installs, refusal, root, run } = olderRoot(t, "33.1.0");
  installKit(root, "coordination-kit", "33.1.0");
  installKit(root, "delivery-kit", "29.0.0");
  const { report } = run();
  assert.deepEqual(
    report.upgraded.map(({ kit }: any) => kit),
    ["workspace-kit"],
  );
  assert.deepEqual(
    [report.kits.installed.coordinationKit, report.kits.installed.deliveryKit],
    ["33.1.0", "29.0.0"],
  );
  installKit(root, "delivery-kit");
  installKit(root, "workspace-kit", "999.0.0");
  assert.match(
    refusal(),
    /^kit-unsupported: workspace-kit: the root has version 999\.0\.0, which is newer than this one/,
  );
  assert.equal(installs.length, 1);
});

test("init needs an app in a root without coordination-kit.json", (t) => {
  const { root, run } = repositories(t, "games");
  assert.throws(() => run(), /--app PATH is required in a root without coordination-kit\.json/);
  assert.ok(!existsSync(join(root, "package.json")));
});

const STOP = "npm --prefix '/games' exec -- workspace-kit stop --all --root '/games'";

test("an upgrade is refused while the installed Workspace Kit reports a session or the runner", (t) => {
  const { installs, refusal, status, text } = olderRoot(t);
  const before = text("package.json");
  status(["live", "stopped", "blocked", "missing", "dead"]);
  assert.equal(
    refusal(),
    "workspace-running: Sessions of this workspace run: ada-0 (live), ada-2 (blocked). " +
      "An upgrade replaces the kits that they use. " +
      `In a terminal outside the sessions, run ${STOP}, and then init again`,
  );
  status([], { status: "running" }, true);
  assert.match(refusal(), /^workspace-running: The delivery runner runs\. /);
  assert.ok(refusal().includes(STOP));
  // stop --all leaves a runner alone that Workspace Kit does not manage.
  status([], { status: "running" });
  assert.match(refusal(), /exec -- delivery-kit runner stop --root/);
  assert.deepEqual([installs, text("package.json")], [[], before]);
  status(["missing", "dead", "stopped"], { status: "not running" });
  assert.equal(refusal(), "accepted");
  assert.equal(installs.length, 1);
});

test("an upgrade is refused when the installed Workspace Kit does not say what runs", (t) => {
  const { installed, installs, refusal, root, status } = olderRoot(t);
  const unknown = (reason: string) => {
    const found = refusal();
    assert.ok(found.startsWith("running-unknown: The installed Workspace Kit does not say"), found);
    assert.ok(found.includes(`run: ${reason}. An upgrade`), found);
    assert.ok(found.includes(STOP), found);
  };
  installed('console.error("coordination-kit.json is broken"); process.exitCode = 3;');
  unknown("its status failed: coordination-kit.json is broken");
  installed("");
  unknown("its status failed: exit 0");
  for (const report of [
    null,
    {},
    { sessions: [] },
    { delivery: { runner: { status: "not running" } } },
    { delivery: { runner: { status: "not running" } }, sessions: [{ name: "ada" }] },
  ]) {
    installed(`console.log(${JSON.stringify(JSON.stringify(report))})`);
    unknown("its status has an unexpected form");
  }
  status([], { status: "unavailable", reason: "no answer" });
  unknown("the delivery runner is unavailable: no answer");
  rmSync(join(root, "node_modules/@andornaut/workspace-kit/dist"), { recursive: true });
  assert.match(refusal(), /^running-unknown: .*CLI missing or invalid/);
  assert.deepEqual(installs, []);
});

test("the installed Workspace Kit is asked without the caller's identity and npx's options", (t) => {
  const { installed, ports, refusal, root } = olderRoot(t);
  ports.env = { ...ports.env, CLAUDE_CODE_SESSION_ID: "x", npm_config_legacy_peer_deps: "true" };
  installed("console.error(JSON.stringify([process.argv.slice(2), Object.keys(process.env)]))");
  const [args, names] = JSON.parse(/failed: (\[\[.*\]\])\. An/.exec(refusal())![1]!);
  assert.deepEqual(args, ["status", "--format", "json", "--root", "/games"]);
  assert.ok(names.includes("PATH"));
  assert.ok(!names.includes("CLAUDE_CODE_SESSION_ID"));
  assert.ok(!names.includes("npm_config_legacy_peer_deps"));
  assert.ok(existsSync(root));
});

test("a failed install leaves the files of the root as they were", (t) => {
  const failing = (at: string) => {
    writeFileSync(join(at, "package.json"), "{}");
    writeFileSync(join(at, "package-lock.json"), "broken");
    throw new Error("npm install failed with exit 1. Its message is above");
  };
  const { ports, root, run, text } = olderRoot(t);
  writeFileSync(join(root, ".gitignore"), "/dist/\n");
  ports.installKits = failing;
  assert.throws(
    () => run(),
    /exit 1\. Its message is above\. package\.json and package-lock\.json are as they were$/,
  );
  assert.deepEqual(
    [text("package.json"), text("package-lock.json"), text(".gitignore")],
    ['{"private":true, "name":"games"}', "{}", "/dist/\n"],
  );
  const fresh = repositories(t, "games", "ada");
  fresh.ports.installKits = failing;
  assert.throws(() => fresh.run("ada"), /as they were$/);
  assert.deepEqual(readdirSync(fresh.root), [".git"]);
});

test("a problem that check finds is reported with the check command", (t) => {
  const { dir, run } = repositories(t, "games", "ada", "bob");
  rmSync(join(dir, "bin"), { recursive: true });
  assert.match(run("ada").report.next[0], /start --harness HARNESS /);
  rmSync(join(dir, "ada"), { recursive: true });
  const { code, report } = run("bob");
  assert.equal(code, 1);
  assert.equal(report.ok, false);
  assert.equal(report.problems[0].code, "working-directory-missing");
  assert.match(report.next[0], /workspace-kit check --root/);
});

test("the problems of a Git branch or remote are reported and do not hold back the start command", (t) => {
  const { problems, run, warnings } = repositories(t, "games", "ada");
  warnings.push({ code: "remote-missing", message: "the checkout has no Git remote" });
  const local = run("ada");
  assert.deepEqual([local.code, codes(local.report)], [0, []]);
  assert.equal(local.report.warnings[0].code, "remote-missing");
  for (const code of ["branch-unresolved", "remote-ambiguous"]) {
    problems.push({ code, message: "fix it with Git" });
  }
  const { code, report } = run("ada");
  assert.equal(code, 1);
  assert.deepEqual(codes(report), ["branch-unresolved", "remote-ambiguous"]);
  assert.match(report.next[0], /workspace-kit start --harness claude /);
  problems.push({ code: "work-files-missing", message: "no work files" });
  assert.match(run("ada").report.next[0], /workspace-kit check /);
});

test("a short name has at most eight characters, is unique and leaves out shared words", () => {
  const none = new Set<string>();
  assert.equal(shortName("ada", none), "ada");
  assert.equal(shortName("workspace-kit", none), "workspac");
  assert.equal(shortName("archie-dog-walks", none), "archie");
  assert.equal(shortName("workspace-kit", new Set(["workspac", "workspa2"])), "workspa3");
  const ids = ["pi-workspace", "pi-roam-context-autocompact", "pi-roam-llama-cpp"];
  const shorts = ids.map((id) =>
    shortName(
      id,
      none,
      ids.filter((other) => other !== id),
    ),
  );
  assert.deepEqual(shorts, ["workspac", "context", "llama"]);
  assert.equal(shortName("delivery-kit", none, ["delivery-kit-old"]), "delivery");
});
