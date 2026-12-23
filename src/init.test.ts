import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, type TestContext, vi } from "vitest";

import workspacePackage from "../package.json" with { type: "json" };
import { runInit, shortName } from "./init.ts";
import { Refusal } from "./refusal.ts";
import { command } from "./testing/command.ts";
import { coordinationKit, crew } from "./testing/coordination-kit.ts";
import { installKit } from "./testing/installed-kit.ts";
import type { Ports } from "./types.ts";

const init = command(runInit, "init");
const PEERS = Object.keys(workspacePackage.peerDependencies);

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
  let report: any;
  const ports: Ports = {
    env: { PATH: bin, COORDINATION_KIT_ROOT: "/another/workspace" },
    ck: coordinationKit({
      revision: 1,
      root,
      crews: [crew("ada", { cwd: join(dir, "ada") })],
      problems,
    }),
    installKits: (at, archives) => {
      installs.push(archives);
      for (const kit of ["coordination-kit", "delivery-kit", "workspace-kit"]) {
        if (!existsSync(join(at, "node_modules/@andornaut", kit))) {
          installKit(at, kit);
        }
      }
    },
    output: (text) => (report = JSON.parse(text)),
  };
  const run = (...apps: string[]) => ({
    code: init(ports, [...apps.flatMap((name) => ["--app", join(dir, name)]), "--root", root]),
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
    problems,
    refusal,
    root,
    run,
    text,
  };
}

test("init sets up an empty repository, and a repeat changes nothing", (t) => {
  const { dir, installs, json, root, run, text } = repositories(t, "games", "ada", "Dog.Walks");
  const { code, report } = run("ada", "Dog.Walks");
  assert.equal(code, 0, JSON.stringify(report.problems));
  // The kits have the shape of check's report.
  assert.deepEqual(Object.keys(report.kits.installed).sort(), [
    "coordinationKit",
    "deliveryKit",
    "workspaceKit",
  ]);
  assert.deepEqual(json("coordination-kit.json"), {
    schema: 3,
    apps: { ada: { path: "../ada" }, "dog-walks": { short: "dog", path: "../Dog.Walks" } },
  });
  assert.deepEqual(json("workspace-kit.json"), { schema: 6 });
  assert.equal(text(".gitignore"), "/node_modules/\n/.*-kit/\n");
  assert.deepEqual(json("package.json"), { private: true });
  assert.ok(existsSync(join(dir, "ada/docs/work/.gitkeep")));
  // The archives are the tested ones, and lie in the peer ranges that this release accepts.
  assert.equal(installs.length, 1);
  for (const name of PEERS) {
    const url = workspacePackage.devDependencies[name as "@andornaut/delivery-kit"];
    assert.ok(installs[0]!.includes(url), url);
  }
  const { version } = workspacePackage;
  assert.ok(installs[0]!.some((url) => url.endsWith(`/v${version}/workspace-kit-${version}.tgz`)));
  assert.deepEqual(
    report.next,
    ["claude", "mistral"].map(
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
  const names = { "@andornaut/coordination-kit": "x", "@andornaut/workspace-kit": "x" };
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
    [["delivery-kit"]],
  );
  assert.ok(!existsSync(join(dir, "ada/docs")), "a registered app is left alone");
});

test("init refuses before it writes anything", (t) => {
  const { dir, installs, refusal, root } = repositories(t, "games", "ada", "other");
  git(join(dir, "ada"), "commit", "-q", "--allow-empty", "-m", "x");
  git(join(dir, "ada"), "worktree", "add", "-q", join(dir, "linked"));
  mkdirSync(join(dir, "ada/inner"));
  mkdirSync(join(dir, "plain"));
  mkdirSync(join(dir, "other/ada"));
  git(join(dir, "other/ada"), "init", "-q");
  assert.match(refusal("none"), /^not-a-primary-checkout: \/none: not a directory/);
  assert.match(refusal("plain"), /not a Git checkout: .*not a git repository/);
  assert.match(refusal("ada/inner"), /not the top of its Git checkout, which is \/ada/);
  assert.match(refusal("linked"), /a linked worktree/);
  assert.match(refusal("ada", "other/ada"), /^app-id-unavailable: .*app ID ada is taken/);
  vi.stubEnv("PATH", join(dir, "bin"));
  try {
    assert.match(
      refusal("ada"),
      /^not-a-primary-checkout: .*: git is not installed or not on PATH$/,
    );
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
    assert.match(refusal("ada"), new RegExp(`^file-invalid: /games/${name}: `));
    assert.equal(readFileSync(join(root, name), "utf8"), content);
    rmSync(join(root, name));
  }
  installKit(root, "coordination-kit", "24.7.0");
  assert.match(refusal("ada"), /^kits-incompatible: .*24\.7\.0 is outside the peer range/);
  assert.ok(!existsSync(join(root, ".gitignore")));
  assert.deepEqual(installs, []);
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

test("a missing Git remote is reported and does not hold back the start command", (t) => {
  const { problems, run } = repositories(t, "games", "ada");
  problems.push({ code: "remote-missing", message: "no remote" });
  const { code, report } = run("ada");
  assert.equal(code, 1);
  assert.match(report.next[0], /workspace-kit start --harness claude /);
  problems.push({ code: "branch-unresolved", message: "no HEAD" });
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
