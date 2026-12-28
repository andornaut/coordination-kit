import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, vi } from "vitest";

import { id } from "../testing/workspace.ts";
import type { ProcessInfo } from "../types.ts";
import { inspectPanes, processes, readProcesses } from "./observation.ts";
import { marker } from "./plan.ts";

const disappearing = vi.hoisted(() => ({ path: null as string | null }));

// Inject a process disappearing after its stat read; every other filesystem call stays real.
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: (path: unknown, ...args: unknown[]) => {
      if (disappearing.path !== null && String(path) === disappearing.path) {
        throw Object.assign(new Error("process disappeared"), { code: "ESRCH" });
      }
      return Reflect.apply(actual.lstatSync, actual, [path, ...args]);
    },
    readFileSync: (path: unknown, ...args: unknown[]) => {
      if (disappearing.path !== null && String(path) === `${disappearing.path}/cmdline`) {
        throw Object.assign(new Error("process disappeared"), { code: "ENOENT" });
      }
      return Reflect.apply(actual.readFileSync, actual, [path, ...args]);
    },
  };
});

const frontend: ProcessInfo = {
  pid: 42,
  ppid: 41,
  harness: "codex",
  conversation: id(1),
  remoteRequested: true,
  mode: "auto",
  cwd: "/repo",
};

test("Bash wrapper descendants are inspected without pane_start_command or terminal contents", () => {
  const all = [
    { pid: 40, ppid: 1 },
    { pid: 41, ppid: 40 },
    frontend,
    { ...frontend, pid: 99, ppid: 1 },
  ];
  const panes = inspectPanes(all, (args) => {
    assert.equal(args.includes("capture-pane"), false);
    assert.equal(args.join(" ").includes("pane_start_command"), false);
    return (
      "%1 | codex-fixture | coordinator | 0 | 40 |  |  |  | codex |  | fixture-title\n" +
      "%2 | codex-fixture | shell | 0 | 50 |  |  |  | bash |  | fixture-shell"
    );
  });
  assert.deepEqual(panes[0]!.frontends, [frontend]);
  assert.deepEqual(
    panes.map((p) => p.shell),
    [false, true],
  );
});

test("a harness that a pane's frontend started is not a frontend of the pane", () => {
  const nested: ProcessInfo = { pid: 45, ppid: 44, harness: "claude", cwd: "/other" };
  const beside: ProcessInfo = { pid: 46, ppid: 41, harness: "pi", cwd: "/repo" };
  const row = "%1 | codex-fixture | ada | 0 | 40 |  |  |  | codex |  | title";
  const frontends = (...more: ProcessInfo[]) =>
    inspectPanes(
      [{ pid: 40, ppid: 1 }, { pid: 41, ppid: 40 }, frontend, { pid: 44, ppid: 42 }, ...more],
      () => row,
    )[0]!.frontends;
  assert.deepEqual(frontends(nested), [frontend]);
  assert.deepEqual(frontends(nested, beside), [frontend, beside]);
});

test("a failed pane inspection names its cause, and a missing server has no panes", () => {
  const failing = (stderr: string) => () => {
    throw Object.assign(new Error("Command failed: tmux list-panes"), { stderr });
  };
  assert.throws(
    () => inspectPanes([], failing("lost server\n")),
    /^Error: tmux inspection unavailable: lost server$/,
  );
  assert.deepEqual(inspectPanes([], failing("no server running on /tmp/tmux-1000/default")), []);
});

test("pane observation decodes printable tmux fields and keeps exact frontend ownership", () => {
  const frontend: ProcessInfo = { pid: 42, harness: "codex", conversation: id(1) };
  const pane = inspectPanes([frontend], (argv) => {
    assert.match(String(argv.at(-1)), /#\{q:pane_id\} \| #\{q:session_name\}/);
    return String.raw`%1 | fixture | other\ \|\ window | 0 | 42 |  |  |  | codex |  | native\ \|\ title`;
  })[0]!;
  assert.equal(pane.pane, "%1");
  assert.equal(pane.window, "other | window");
  assert.equal(pane.title, "native | title");
  assert.deepEqual(pane.frontends, [frontend]);
});

test("process snapshot follows exact argv identity and CWD only", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "session-proc-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  mkdirSync(join(dir, "42"));
  writeFileSync(join(dir, "42/stat"), "42 (codex) S 41 0");
  writeFileSync(
    join(dir, "42/cmdline"),
    ["codex", "resume", "--approve-for-me", "--remote", "unix:///socket", id(1), ""].join("\0"),
  );
  symlinkSync("/repo", join(dir, "42/cwd"));
  assert.deepEqual(processes(dir, "/socket"), [frontend]);
  // A process that has ended and that its parent has not read is no frontend.
  mkdirSync(join(dir, "44"));
  writeFileSync(join(dir, "44/stat"), "44 (codex) Z 1 0");
  mkdirSync(join(dir, "43"));
  writeFileSync(join(dir, "43/stat"), "43 (unrelated name) S 1 0");
  assert.deepEqual(processes(dir, "/socket"), [
    frontend,
    { pid: 43, ppid: 1 },
    { pid: 44, ppid: 1 },
  ]);
});

test("a process that disappears before its command line is read is omitted", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "session-proc-race-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  const path = join(dir, "42");
  mkdirSync(path);
  writeFileSync(join(path, "stat"), "42 (codex) S 41 0");
  disappearing.path = path;
  try {
    assert.deepEqual(processes(dir, "/socket"), []);
  } finally {
    disappearing.path = null;
  }
});

test("Vibe native frontend candidate carries the Linux process start ticks", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vibe-proc-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  mkdirSync(join(dir, "42"));
  const fields = Array<string>(20).fill("0");
  fields[0] = "S";
  fields[1] = "41";
  fields[19] = "98765";
  writeFileSync(join(dir, "42/stat"), `42 (vibe-rs) ${fields.join(" ")}`);
  writeFileSync(
    join(dir, "42/cmdline"),
    ["vibe", "--resume", id(1), "--approval-policy", "smart-approve", ""].join("\0"),
  );
  symlinkSync("/repo", join(dir, "42/cwd"));
  assert.deepEqual(processes(dir, "/run/codex.sock"), [
    {
      pid: 42,
      ppid: 41,
      harness: "vibe",
      conversation: id(1),
      mode: "auto",
      remoteRequested: false,
      cwd: "/repo",
      startTime: "98765",
    },
  ]);
});

test("actual tmux inventory format preserves an empty final pane title", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "empty-vibe-pane-title-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  const line = [
    String.raw`\%0`,
    "vibe-fixture",
    "ada",
    "1",
    "209",
    "ada",
    "vibe",
    id(1),
    "tmux",
    marker("ada", "vibe", id(1)),
    "",
  ].join(" | ");
  writeFileSync(
    join(dir, "tmux"),
    `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(`${line}\n`)});\n`,
    { mode: 0o700 },
  );
  vi.stubEnv("PATH", dir);
  try {
    const [observed] = inspectPanes([]);
    assert.equal(observed?.pane, "%0");
    assert.equal(observed?.dead, true);
    assert.equal(observed?.title, "");
    assert.equal(observed?.conversation, id(1));
    assert.deepEqual(observed?.frontends, []);
  } finally {
    vi.unstubAllEnvs();
  }
});

test.skipIf(process.platform !== "darwin")(
  "reads a frontend from the process table of macOS",
  async (t) => {
    const conversation = "6f1f7a52-6c0e-4c0b-8a55-0d2f0f7f3a11";
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "mac é ")));
    const child = spawn(
      process.execPath,
      ["-e", "console.log(1);setTimeout(()=>{},60000)", "--", "--resume", conversation],
      { argv0: "claude", cwd, stdio: ["ignore", "pipe", "inherit"] },
    );
    t.onTestFinished(() => void child.kill());
    await once(child.stdout, "data");
    const found = readProcesses({}, { codexControlSocket: "/s" }).find(
      ({ pid }) => pid === child.pid,
    );
    assert.equal(found?.harness, "claude");
    assert.equal(found.conversation, conversation);
    assert.equal(found.cwd, cwd);
    assert.equal(found.ppid, process.pid);
    assert.match(found.startTime!, /^\d+$/u);
  },
);
