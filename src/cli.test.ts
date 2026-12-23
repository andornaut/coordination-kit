import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { test, type TestContext, vi } from "vitest";

import workspacePackage from "../package.json" with { type: "json" };
import { main } from "./cli.ts";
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

test("--version prints the package version, and --json adds the CLI digest", () => {
  const run = (...args: string[]) => spawned(args);
  const plain = run("--version");
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, `${workspacePackage.version}\n`);
  const json = run("--version", "--json");
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), {
    schema: 1,
    version: workspacePackage.version,
    distSha256: createHash("sha256").update(readFileSync(CLI)).digest("hex"),
  });
});

test("usage errors print the message and a help hint on stderr and exit 2", async () => {
  const usage = (message: string, command?: string) =>
    `workspace-kit: ${message}\nHint: run workspace-kit ${command ? `${command} ` : ""}--help\n`;
  for (const [args, message, command] of [
    [["bogus"], "Unknown command: bogus"],
    [["--bogus"], "Unknown option --bogus"],
    [["--root", "/nonexistent"], "Missing COMMAND"],
    [["start", "--bogus", "example"], "Unknown option --bogus for start", "start"],
    [["check", "--format=yaml"], "Unsupported --format yaml: use text or json", "check"],
    [["start", "app", "--count", "2"], "--count needs --harness", "start"],
    [["start", "--harness", "claude", "--all"], "Unknown option --all for start", "start"],
    [
      ["start", "--harness", "claude", "--count", "0"],
      "--count must be a whole number from 1 to 99",
      "start",
    ],
    [["stop"], "stop needs a selection: stop NAME...|[--crew C] [--harness H]|--all", "stop"],
    [
      ["stop", "--harness", "gemini"],
      "Unknown harness gemini: use claude, codex, mistral, pi or pi-roam",
      "stop",
    ],
    [
      ["restart"],
      "restart needs a selection: restart NAME...|[--crew C] [--harness H]|--all",
      "restart",
    ],
    [
      ["stop", "example", "--all"],
      "Select sessions by NAME, by --crew and --harness, or with --all",
      "stop",
    ],
    [["help", "bogus"], "Unknown command: bogus"],
    [["help", "start", "stop"], "help takes at most one COMMAND", "help"],
    [["--version", "--root", "/x"], "Unknown option --root for --version"],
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
  assert.deepEqual(
    [status, stdout, stderr],
    [2, "", usage("Unknown option --bogus for start", "start")],
  );
});

test("help COMMAND prints the help that COMMAND --help prints", async () => {
  const run = async (...args: string[]) => {
    const result = await cli(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const top = await run("--help");
  assert.match(top, /^Usage: workspace-kit /);
  assert.match(top, /\n {2}help +Show the help of COMMAND/);
  assert.match(top, /\n {2}--format text\|json +Output format/);
  assert.equal(await run("help"), top);
  assert.equal(await run(), top);
  assert.equal(await run("--root", "/nonexistent", "-h"), top);
  for (const command of ["check", "status", "instructions", "start", "stop", "restart"]) {
    // eslint-disable-next-line no-await-in-loop
    const help = await run(command, "--help");
    assert.match(help, new RegExp(`^Usage: workspace-kit ${command}\\b`));
    for (const other of [
      ["help", command],
      ["--format", "json", "help", command],
      ["-h", command],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await run(...other), help);
    }
  }
  assert.match(await run("help", "help"), /^Usage: workspace-kit help \[COMMAND\]/);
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
  assert.equal(await main(["check", "--send"], ""), 2);
  assert.match(output, /Unknown option --send for check/);
  const help = async (...args: string[]) => {
    assert.equal(await main(args, ""), 0);
    return output;
  };
  const top = await help("--help", "--root", "/nonexistent");
  for (const command of ["check", "status", "instructions", "start", "stop", "regroup"]) {
    assert.match(top, new RegExp(`\\n {2}${command} `));
  }
  assert.doesNotMatch(top, /--send/);
  assert.match(await help("instructions", "-h"), /Usage: .* instructions NAME\.\.\.\|\[--crew C\]/);
  assert.match(output, /--send/);
  assert.match(
    await help("start", "--help"),
    /Usage: .* start \[CREW\.\.\.\] \[--harness HARNESS\]/,
  );
  assert.match(output, /--count N/);
  assert.doesNotMatch(output, /--all/);
});

test("the CLI takes --root anywhere, then COORDINATION_KIT_ROOT, and exits 3 without workspace-kit.json", async (t) => {
  const fromEnv = realpathSync(workspace(t).root);
  const fromFlag = realpathSync(workspace(t).root);
  const missing = (root: string) => ({
    error: "config-missing",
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

test("the CLI refuses an unknown session or crew with exit 3", async (t) => {
  const layout = workspace(t);
  const root = realpathSync(layout.root);
  const entry = installKit(layout.root);
  const ck = coordinationKit({ revision: 1, crews: [crew("example", { cwd: root })] });
  const { stdout } = ck(root, ["crew", "list"]);
  writeFileSync(entry, `console.log(${JSON.stringify(stdout)});\n`);
  writeFileSync(join(root, "workspace-kit.json"), JSON.stringify({ schema: 6 }));
  const session = { error: "unknown-session", session: "nobody" };
  for (const [args, refusal] of [
    [["check", "nobody"], session],
    [["status", "nobody"], session],
    [["instructions", "nobody"], session],
    [["stop", "nobody"], session],
    [["restart", "nobody"], session],
    [["status", "--crew", "nobody"], { error: "unknown-crew", crew: "nobody" }],
    [["start", "nobody", "--harness", "claude"], { error: "unknown-crew", crew: "nobody" }],
  ] as [string[], object][]) {
    // eslint-disable-next-line no-await-in-loop
    const result = await cli(...args, "--root", root, "--format", "json");
    assert.equal(result.status, 3, `${args.join(" ")} exits 3: ${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stderr), refusal);
  }
  const text = spawned(["stop", "nobody", "--root", root]);
  assert.deepEqual(
    [text.status, text.stderr],
    [3, "workspace-kit: Unknown session nobody [unknown-session]\n"],
  );
});
