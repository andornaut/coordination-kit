import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { test, type TestContext, vi } from "vitest";

import workspacePackage from "../package.json" with { type: "json" };
import { main } from "./cli.ts";
import { workspaceRoot } from "./command-line.ts";
import { coordinationKit, crew } from "./testing/coordination-kit.ts";
import { installKit } from "./testing/installed-kit.ts";

function workspace(test: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "workspace-kit-session-"));
  test.onTestFinished(() => rmSync(root, { recursive: true }));
  const coordinationDir = join(root, ".coordination-kit");
  return { root, coordinationDir, stateDir: join(root, ".workspace-kit") };
}

const CLI = fileURLToPath(new URL("./bin.ts", import.meta.url));

/** The CLI as its own process, which proves the executable's exit status and streams. */
const spawned = (args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
  spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", ...options });

/** The CLI in this process: its exit status and what it printed. */
async function cli(...args: string[]): Promise<{ status: number; stdout: string; stderr: string }> {
  const printed = { log: "", error: "" };
  const spies = (["log", "error"] as const).map((stream) =>
    vi.spyOn(console, stream).mockImplementation((text) => void (printed[stream] += `${text}\n`)),
  );
  try {
    const status = await main(args, CLI);
    return { status, stdout: printed.log, stderr: printed.error };
  } finally {
    spies.forEach((spy) => spy.mockRestore());
  }
}

test("--version prints the package version, and --format json adds the CLI digest", () => {
  const run = (...args: string[]) => spawned(args);
  const plain = run("--version");
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, `${workspacePackage.version}\n`);
  const json = run("--version", "--format", "json");
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), {
    schema: 1,
    version: workspacePackage.version,
    distSha256: createHash("sha256").update(readFileSync(CLI)).digest("hex"),
  });
});

test("the version installed at the root runs the command, and a newer init runs itself", (t) => {
  const { root } = workspace(t);
  const elsewhere = workspace(t).root;
  const pin = (version: string) =>
    writeFileSync(
      installKit(root, "workspace-kit", version),
      "console.log('pinned', ...process.argv.slice(2)); process.exitCode = 7;",
    );
  const env = { ...process.env, COORDINATION_KIT_ROOT: "" };
  const pinned = (args: string[], options: Parameters<typeof spawned>[1] = {}) => {
    const { status, stdout } = spawned(args, { cwd: elsewhere, env, ...options });
    return status === 7 && stdout === `pinned ${args.join(" ")}\n`;
  };

  pin("0.0.1");
  assert.ok(pinned(["status", "--root", root]));
  assert.ok(pinned([`--root=${root}`, "future-command", "--future-option"]));
  assert.ok(pinned(["--version"], { cwd: root }));
  assert.ok(pinned(["status"], { env: { ...env, COORDINATION_KIT_ROOT: root } }));
  assert.ok(!pinned(["--version"]));
  assert.ok(!pinned(["init", "--help"], { cwd: root }));

  pin("999.0.0");
  assert.ok(pinned(["init", "--app", "a"], { cwd: root }));
  assert.ok(!pinned(["init", "--help"], { env: { ...env, COORDINATION_KIT_ROOT: root } }));
});

test("usage errors print the message and a help hint on stderr and exit 2", async () => {
  const usage = (message: string, command?: string) =>
    `workspace-kit: ${message}\nHint: run workspace-kit ${command ? `${command} ` : ""}--help\n`;
  for (const [args, message, command] of [
    [["bogus"], 'unknown command "bogus"'],
    [["--bogus"], "unknown option --bogus"],
    [["--root", "/nonexistent"], "COMMAND is required"],
    [["start", "--bogus", "example"], "unknown option --bogus", "start"],
    // An option's value can be a secret, so no message has it.
    [["start", "--bogus=value"], "unknown option --bogus", "start"],
    [["check", "--format=yaml"], "--format must be text or json", "check"],
    [["start", "app", "--count", "2"], "--count needs --harness", "start"],
    [
      ["init", "--app", "a", "--app", "b", "--crew", "art"],
      "--crew needs exactly one --app",
      "init",
    ],
    [
      ["init", "--app", "a", "--crew", "Art"],
      '--crew: a name has lowercase letters, digits, "-" and "_", at most 64',
      "init",
    ],
    [["start", "--harness", "claude", "--all"], "unknown option --all", "start"],
    [["status", "--all"], "unknown option --all", "status"],
    [["stop", "--session"], "--session needs a value", "stop"],
    [["stop", "--harness", "--all"], "--harness needs a value", "stop"],
    [["check", "--root"], "--root needs a value", "check"],
    [["check", "ada"], "check takes no argument", "check"],
    [
      ["start", "--harness", "claude", "--count", "0"],
      "--count must be a whole number from 1 to 99",
      "start",
    ],
    [
      ["start", "--session", "ada", "--harness", "claude"],
      "--harness creates sessions in a crew, so it cannot be combined with --session",
      "start",
    ],
    [["stop"], "ADDRESS, --session, --harness or --all is required", "stop"],
    [["instruct"], "ADDRESS, --session, --harness or --all is required", "instruct"],
    [
      ["stop", "--harness", "gemini"],
      "--harness must be claude, codex, vibe, pi or pi-roam",
      "stop",
    ],
    [
      ["stop", "example", "--all"],
      "--all cannot be combined with ADDRESS, --session or --harness",
      "stop",
    ],
    [["help", "bogus"], 'unknown command "bogus"'],
    [["help", "start", "stop"], 'unknown command "start stop"'],
    [["--version", "--json"], "unknown option --json"],
  ] as [string[], string, string?][]) {
    // eslint-disable-next-line no-await-in-loop
    const result = await cli(...args);
    assert.deepEqual(
      result,
      { status: 2, stdout: "", stderr: usage(message, command) },
      args.join(" "),
    );
  }
  const { status, stderr, stdout } = spawned(["start", "--bogus", "example"]);
  assert.deepEqual([status, stdout, stderr], [2, "", usage("unknown option --bogus", "start")]);
});

test("help COMMAND prints the help that COMMAND --help prints", async () => {
  const run = async (...args: string[]) => {
    const result = await cli(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const top = await run("--help");
  assert.match(top, /^usage: workspace-kit /);
  assert.match(top, /\n {2}help +Show the help of COMMAND/);
  assert.match(top, /\n {2}--format text\|json +Text by default/);
  assert.equal(await run("help"), top);
  assert.equal(await run(), top);
  assert.equal(await run("--root", "/nonexistent", "-h"), top);
  for (const command of ["check", "instruct", "start", "stop"]) {
    // eslint-disable-next-line no-await-in-loop
    const help = await run(command, "--help");
    assert.match(help, new RegExp(`^usage: workspace-kit ${command}\\b`));
    for (const other of [
      ["help", command],
      ["--format", "json", "help", command],
      ["-h", command],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await run(...other), help);
    }
  }
  assert.match(await run("help", "help"), /^usage: workspace-kit help \[COMMAND\]/);
  assert.equal(await run("help", "--help"), await run("help", "help"));
  const { status, stdout } = spawned(["help", "start"]);
  assert.deepEqual([status, stdout], [0, await run("start", "--help")]);
});

test("help comes from the command table without inspecting the workspace", async ({
  onTestFinished,
}) => {
  let output = "";
  const print = (value: string) => void (output = value);
  const spies = [
    vi.spyOn(console, "log").mockImplementation(print),
    vi.spyOn(console, "error").mockImplementationOnce(print),
  ];
  onTestFinished(() => spies.forEach((spy) => spy.mockRestore()));
  assert.equal(await main(["check", "--count"], ""), 2);
  assert.match(output, /unknown option --count/);
  const help = async (...args: string[]) => {
    assert.equal(await main(args, ""), 0);
    return output;
  };
  const top = await help("--help", "--root", "/nonexistent");
  for (const command of ["check", "status", "instruct", "start", "stop", "regroup"]) {
    assert.match(top, new RegExp(`\\n {2}${command} `));
  }
  // Kit code runs rebind.
  assert.doesNotMatch(top, /rebind/);
  assert.match(
    await help("instruct", "-h"),
    /usage: .* instruct \[ADDRESS\.\.\.\] \[--session NAME\]\.\.\. \[--harness HARNESS\]\|--all/,
  );
  assert.match(await help("start", "--help"), /usage: .* start \[ADDRESS\.\.\.\]/);
  assert.match(output, /--count N/);
  assert.doesNotMatch(output, /--all/);
  const words = (value: string) => value.replaceAll(/\s+/g, " ");
  assert.match(words(output), /pi or pi-roam\. Also create its missing sessions\./);
  assert.match(words(output), /Without ADDRESS or --session, also start the workspace's/);
  assert.match(words(await help("stop", "-h")), /pi or pi-roam\. --all/);
  assert.match(words(output), /Select the session NAME, as workspace-kit status prints it\./);
  const init = words(await help("init", "-h"));
  assert.match(init, /--root DIR The root; else the working directory\. --format/);
  assert.doesNotMatch(init, /COORDINATION_KIT_ROOT/);
});

test("the CLI takes --root anywhere, then COORDINATION_KIT_ROOT, and exits 3 without workspace-kit.json", async (t) => {
  const fromEnv = realpathSync(workspace(t).root);
  const fromFlag = realpathSync(workspace(t).root);
  const missing = (root: string) => ({
    error: "config-missing",
    reason: `${join(root, "workspace-kit.json")}: workspace configuration missing`,
    path: join(root, "workspace-kit.json"),
  });
  vi.stubEnv("COORDINATION_KIT_ROOT", fromEnv);
  t.onTestFinished(() => void vi.unstubAllEnvs());
  for (const [command, all] of [
    ["check", []],
    ["status", []],
    ["start", ["--harness", "claude"]],
    ["stop", ["--all"]],
  ] as [string, string[]][]) {
    for (const [args, expected] of [
      [[command, "--root", fromFlag, "--format=json"], fromFlag],
      [["--root", fromFlag, "--format", "json", command], fromFlag],
      [[`--root=${fromFlag}`, "--format", "json", command], fromFlag],
      [[command, "--format=json"], fromEnv],
    ] as [string[], string][]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await cli(...args, ...all);
      assert.equal(result.status, 3, `${command} exits 3`);
      assert.deepEqual(JSON.parse(result.stderr), missing(expected));
    }
  }
  // The executable reads the variable of its own environment, whatever its directory.
  const result = spawned(["check", "--format=json"], {
    cwd: tmpdir(),
    env: { ...process.env, COORDINATION_KIT_ROOT: fromFlag },
  });
  assert.equal(result.status, 3);
  assert.deepEqual(JSON.parse(result.stderr), missing(fromFlag));
});

test("a directory in a linked worktree means the same one of the primary checkout as the root", (t) => {
  const root = realpathSync(workspace(t).root);
  const linked = join(root, "linked");
  const git = join(root, "app/.git");
  const nested = join(linked, "docs");
  mkdirSync(join(git, "worktrees/linked"), { recursive: true });
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(git, "worktrees/linked/commondir"), "../..\n");
  writeFileSync(join(linked, ".git"), `gitdir: ${join(git, "worktrees/linked")}\n`);
  const app = join(root, "app");
  for (const [directory, expected] of [
    [linked, app],
    [nested, join(app, "docs")],
    [app, app],
  ] as const) {
    assert.equal(workspaceRoot({}, { root: directory }), expected);
    assert.equal(
      workspaceRoot({ COORDINATION_KIT_ROOT: directory }, { root: undefined }),
      expected,
    );
  }
  // A submodule has a .git file too, and is its own checkout.
  const submodule = join(root, "app/module");
  mkdirSync(join(git, "modules/module"), { recursive: true });
  mkdirSync(submodule);
  writeFileSync(join(submodule, ".git"), "gitdir: ../.git/modules/module\n");
  assert.equal(workspaceRoot({}, { root: submodule }), submodule);
});

test("a command that needs a missing or unsupported kit is refused with the kit's name", async (t) => {
  const { root } = workspace(t);
  writeFileSync(join(root, "workspace-kit.json"), JSON.stringify({ schema: 7 }));
  const refusal = async () => {
    const { status, stderr } = await cli("status", "--root", root, "--format", "json");
    assert.equal(status, 3, stderr);
    return JSON.parse(stderr);
  };
  const missing = await refusal();
  assert.equal(missing.error, "kit-missing");
  assert.match(missing.reason, /Coordination Kit/);
  installKit(root, "coordination-kit", "31.0.0", 3);
  assert.equal((await refusal()).error, "kit-unsupported");
});

test("the CLI refuses an unknown session or address with exit 3", async (t) => {
  const layout = workspace(t);
  const root = realpathSync(layout.root);
  const entry = installKit(layout.root);
  const ck = coordinationKit({ revision: 1, crews: [crew("example", { cwd: root })] });
  const { stdout } = ck(root, ["crew", "list"]);
  writeFileSync(entry, `console.log(${JSON.stringify(stdout)});\n`);
  writeFileSync(join(root, "workspace-kit.json"), JSON.stringify({ schema: 7 }));
  const address = {
    error: "address-unknown",
    reason: "no crew or app nobody",
    address: "nobody",
  };
  for (const [args, refusal] of [
    [["status", "nobody"], address],
    [["instruct", "nobody"], address],
    [["stop", "nobody"], address],
    [["restart", "nobody"], address],
    [["start", "nobody", "--harness", "claude"], address],
    [
      ["status", "--session", "nobody"],
      { error: "session-unknown", reason: "no session nobody", session: "nobody" },
    ],
  ] as [string[], object][]) {
    // eslint-disable-next-line no-await-in-loop
    const result = await cli(...args, "--root", root, "--format", "json");
    assert.equal(result.status, 3, `${args.join(" ")} exits 3: ${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stderr), refusal);
  }
  const text = spawned(["stop", "nobody", "--root", root]);
  assert.deepEqual(
    [text.status, text.stderr],
    [3, "workspace-kit: no crew or app nobody (address-unknown)\n"],
  );
});
