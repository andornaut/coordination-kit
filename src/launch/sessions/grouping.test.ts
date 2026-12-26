// The group of Claude, Codex and Vibe sessions through the real start, regroup and status commands,
// with scripted Claude panes and a clock that takes no real time.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import { runInstruct } from "./instruct.ts";
import { runRegroup } from "./regroup.ts";
import { runStart } from "./start.ts";
import { runStatus } from "../status.ts";
import { virtualClock } from "../testing/clock.ts";
import { command } from "../testing/command.ts";
import { coordinationKit, crew, type FixtureState } from "../testing/coordinationKit.ts";
import { CHANNELS_DIALOG, FakeClaude, QUESTION_DIALOG } from "../testing/fakeClaude.ts";
import { installKit } from "../testing/installedKit.ts";
import type { Pane, Ports, ProcessInfo } from "../types.ts";

const regroup = command(runRegroup, "regroup");
const instruct = command(runInstruct, "instruct");
const readStatus = command(runStatus, "status");
const start = command(runStart, "start");
/** start for the Claude sessions of the crews in ARGV. */
const startClaude = command(runStart, "start", "--harness", "claude");
const conversation = (index: number) => `00000000-0000-4000-8000-00000000000${index}`;

/** A workspace with the single-crew apps NAMES, each with a Claude session that launches in the root. */
function workspace(t: TestContext, names = ["app"], directory = "workspace") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "session-grouping-")));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  const root = join(dir, directory);
  mkdirSync(root);
  installKit(root);
  installKit(root, "workspace-kit");
  writeFileSync(
    join(root, "workspace-kit.json"),
    JSON.stringify({
      schema: 7,
      tmuxSessionSuffix: "fixture",
      harnesses: { claude: { remoteControl: true } },
    }),
  );
  const cwd = (name: string) => join(dir, name);
  const clock = virtualClock();
  const sent: string[] = [];
  const state: FixtureState = {
    revision: 1,
    root,
    codexControlSocket: "/socket",
    send: (args) => {
      sent.push(args.join(" "));
      return { message: { id: "m", state: "sent" }, wake: { status: "accepted" } };
    },
    crews: names.map((name, index) => {
      mkdirSync(cwd(name));
      return crew(
        name,
        { cwd: cwd(name), claudeLaunchCwd: root },
        { harness: "claude", conversation: conversation(index) },
      );
    }),
  };
  const claudes: Record<string, FakeClaude> = {};
  const tmuxCalls: string[][] = [];
  let pids = 100;
  /** The session NAME, live in its working directory and registered there. */
  const live = (name: string): FakeClaude => {
    const { cwd: work, sessions: members } = state.crews.find((entry) =>
      entry.sessions.some((member) => member.name === name),
    )!;
    const id = members[0]!.conversation;
    const process: ProcessInfo = {
      pid: ++pids,
      ppid: 1,
      harness: "claude",
      conversation: id,
      startTime: "1",
      mode: "auto",
      remoteRequested: true,
      cwd: work,
    };
    const claude = new FakeClaude(
      {
        pane: `%${names.indexOf(name)}`,
        tmuxSession: "claude-fixture",
        window: name,
        name,
        harness: "claude",
        conversation: id,
        frontends: [process],
      },
      process,
    );
    claudes[name] = claude;
    claude.register();
    return claude;
  };
  /** Runs for each launched session once its channel dialog is confirmed. */
  const launch = { register: (claude: FakeClaude) => claude.register() };
  const all = () => Object.values(claudes).filter(({ running }) => running);
  const extra: { panes: Pane[]; processes: ProcessInfo[] } = {
    panes: [],
    processes: [],
  };
  let report: any;
  const ports: Ports = {
    codexServerStart: () => {},
    codexTrust: async () => true,
    env: { HOME: join(dir, "home") },
    ck: coordinationKit(state),
    dk: () => ({ status: 1, stdout: "", stderr: "unused" }),
    pid: 1,
    ...clock,
    processes: () => [...all().map(({ process }) => process), ...extra.processes],
    panes: () => [...all().map(({ pane }) => pane), ...extra.panes],
    tmux: (args) => {
      tmuxCalls.push(args);
      if (args[0] === "list-sessions" || args[0] === "set-option" || args[0] === "run-shell") {
        return "";
      }
      if (args[0] === "new-session") {
        const claude = live(args[args.indexOf("-n") + 1]!);
        const old = claude.registration!;
        claude.registration = null;
        delete claude.createdIn[old];
        claude.lines = ["Welcome back"];
        claude.process.cwd = args[args.indexOf("-c") + 1]!;
        claude.dialog = CHANNELS_DIALOG;
        return claude.pane.pane;
      }
      const claude = Object.values(claudes).find(
        ({ pane }) => pane.pane === args[args.indexOf("-t") + 1],
      );
      if (args[0] === "send-keys") {
        claude!.dialog = null;
        launch.register(claude!);
        return "";
      }
      return claude!.tmux(args);
    },
    codexThreadName: async () => "unchanged",
    output: (text) => (report = JSON.parse(text)),
  };
  const run = async (
    command: (ports: Ports, argv: string[]) => number | Promise<number>,
    ...args: string[]
  ) => ({ code: await command(ports, [...args, "--root", root]), report });
  const recordFile = (index = 0) =>
    join(root, `.workspace-kit/session-frontends/${conversation(index)}.registration.json`);
  return {
    claudes,
    clock,
    cwd,
    extra,
    launch,
    live,
    ports,
    recordFile,
    root,
    run,
    sent,
    state,
    tmuxCalls,
  };
}

const codes = (report: any): string[] => report.problems.map((found: any) => found.code);
const groupDir = (root: string) => join(root, ".workspace-kit/group");
/** The commands that regroup a session of TITLE in CWD, launched in ROOT. */
const sequence = (root: string, title: string, cwd: string) => [
  "/remote-control",
  "Up",
  "Up",
  "Enter",
  `/rename ${title}`,
  `/cd ${groupDir(root)}`,
  "/remote-control",
  `/cd ${cwd}`,
];

test("start records the registration of a conversation that it creates", async (t) => {
  const { claudes, cwd, recordFile, root, run, state } = workspace(t);
  state.failures = { app: "conversation-missing" };
  const { code, report } = await run(startClaude, "app");
  assert.equal(code, 0, JSON.stringify(report.problems));
  const { process, registration, submitted } = claudes.app!;
  assert.deepEqual(submitted, [`/cd ${cwd("app")}`]);
  assert.equal(report.sessions[0].reason, undefined);
  assert.deepEqual(report.sessions[0].group, { state: "verified", directory: root });
  const { at, ...record } = JSON.parse(readFileSync(recordFile(), "utf8"));
  assert.deepEqual(record, { registration, directory: root, pid: process.pid, startTime: "1" });
  assert.ok(Date.parse(at) >= 0);
  assert.equal(statSync(recordFile()).mode & 0o777, 0o600);
  const status = (await run(readStatus, "--session", "app")).report;
  assert.deepEqual(status.sessions[0].group, { state: "verified", directory: root });
  assert.ok(!codes(status).includes("group-unverified"));
});

test("start reconnects a resumed conversation without a record, and later trusts the record", async (t) => {
  const { claudes, cwd, launch, root, run, sent } = workspace(t);
  // Claude reattaches a resumed conversation to its registration.
  launch.register = (claude) => claude.register("session_01Old");
  const first = await run(startClaude, "app");
  assert.equal(first.code, 0, JSON.stringify(first.report.problems));
  const { createdIn, registration, submitted } = claudes.app!;
  assert.deepEqual(submitted, [
    "/remote-control",
    "Up",
    "Up",
    "Enter",
    "/remote-control",
    `/cd ${cwd("app")}`,
  ]);
  assert.notEqual(registration, "session_01Old");
  assert.equal(createdIn[registration!], root);
  assert.equal(sent.length, 1);
  claudes.app!.running = false;
  launch.register = (claude) => claude.register(registration!);
  const second = await run(startClaude, "app");
  assert.equal(second.code, 0);
  assert.deepEqual(claudes.app!.submitted, [`/cd ${cwd("app")}`]);
  assert.equal(
    (await run(readStatus, "--session", "app")).report.sessions[0].group.state,
    "verified",
  );
});

test("start reconnects a session that launches in its working directory there, without a move", async (t) => {
  const { claudes, cwd, run, sent, state } = workspace(t);
  state.crews[0]!.claudeLaunchCwd = cwd("app");
  const { code, report } = await run(startClaude, "app");
  assert.equal(code, 0, JSON.stringify(report.problems));
  const { createdIn, registration, submitted } = claudes.app!;
  assert.deepEqual(submitted, ["/remote-control", "Up", "Up", "Enter", "/remote-control"]);
  assert.equal(createdIn[registration!], cwd("app"));
  assert.equal(sent.length, 1);
});

test("a session whose group cannot be verified still moves and is instructed", async (t) => {
  for (const [prepare, reason] of [
    [() => {}, /did not report Remote Control within 30 seconds/],
    [
      (claude: FakeClaude) =>
        claude.lines.push(
          "the pane shows /remote-control is active at session_01Quoted",
          '"/remote-control is active"',
        ),
      /did not report Remote Control/,
    ],
    [
      (claude: FakeClaude) => {
        claude.register();
        claude.footer = "  esc to interrupt";
      },
      /Disconnect Remote Control: The session is busy/,
    ],
    [
      (claude: FakeClaude) => {
        claude.register();
        claude.ignored.add("/remote-control");
      },
      /menu did not open/,
    ],
  ] as [(claude: FakeClaude) => void, RegExp][]) {
    const { claudes, clock, cwd, launch, run, sent, tmuxCalls } = workspace(t);
    launch.register = prepare;
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(startClaude, "app");
    assert.equal(code, 1);
    assert.deepEqual(codes(report), ["group-unverified"]);
    assert.match(report.problems[0].message, reason);
    const busy = claudes.app!.footer.includes("interrupt");
    assert.match(
      report.problems[0].message,
      busy
        ? /A regroup is scheduled for when the session is idle$/
        : /workspace-kit regroup --session app$/,
    );
    assert.equal(report.sessions[0].regroup?.action, busy ? "scheduled" : undefined);
    const scheduled = tmuxCalls.filter(([name]) => name === "run-shell");
    assert.equal(scheduled.length, busy ? 1 : 0);
    assert.equal(report.sessions[0].state, "live");
    assert.equal(claudes.app!.process.cwd, cwd("app"));
    assert.equal(sent.length, 1);
    assert.ok(clock.now() < 60000);
  }
});

test("a slow registration delays only its own session", async (t) => {
  const { claudes, clock, launch, run, state } = workspace(t, ["fast", "slow"]);
  state.failures = { fast: "conversation-missing", slow: "conversation-missing" };
  const movedAt: Record<string, number> = {};
  launch.register = (claude) => {
    const name = String(claude.pane.name);
    claude.after = (command) => {
      if (command.startsWith("/cd")) {
        movedAt[name] = clock.now();
      }
    };
    if (name === "fast") {
      claude.register();
    } else {
      clock.at(clock.now() + 20000, () => claude.register());
    }
  };
  const { code, report } = await run(startClaude, "fast", "slow");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.ok(movedAt.fast! < 10000);
  assert.ok(movedAt.slow! >= 20000 && movedAt.slow! < 30000);
  assert.equal(claudes.slow!.submitted.length, 1);
});

test("regroup gives sessions a new registration in their launch directory, once", async (t) => {
  const { cwd, live, root, run, state, tmuxCalls } = workspace(t, ["app", "lib"]);
  state.crews[1]!.claudeLaunchCwd = cwd("lib");
  const stopped = await run(regroup, "--session", "app");
  assert.deepEqual([stopped.code, stopped.report.schema], [0, 5]);
  assert.deepEqual(
    [stopped.report.sessions[0].action, stopped.report.sessions[0].reason],
    ["unchanged", "The session does not run"],
  );
  const [app, lib] = [live("app"), live("lib")];
  const before = [app.registration, lib.registration];
  const unverified = (await run(readStatus, "--session", "app", "--session", "lib")).report;
  assert.equal(codes(unverified).filter((code) => code === "group-unverified").length, 2);
  const { code, report } = await run(regroup, "--all");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(
    report.sessions.map(({ action, group, name }: any) => [name, action, group]),
    [
      ["app", "regrouped", { state: "verified", directory: root }],
      ["lib", "regrouped", { state: "verified", directory: cwd("lib") }],
    ],
  );
  assert.deepEqual(app.submitted, sequence(root, "app", cwd("app")));
  assert.deepEqual(
    lib.submitted,
    sequence(root, "lib", cwd("lib")).filter((command) => !command.startsWith("/cd")),
  );
  assert.equal(app.createdIn[app.registration!], groupDir(root));
  assert.equal(statSync(groupDir(root)).mode & 0o777, 0o700);
  assert.notDeepEqual([app.registration, lib.registration], before);
  assert.equal(app.process.cwd, cwd("app"));
  // It reads and types only: no launch, stop or restart.
  assert.deepEqual([...new Set(tmuxCalls.map(([name]) => name))].toSorted(), [
    "capture-pane",
    "display-message",
    "if-shell",
  ]);
  const count = app.submitted.length;
  const again = await run(regroup, "--session", "app");
  assert.equal(again.code, 0);
  assert.equal(again.report.sessions[0].action, "unchanged");
  assert.equal(app.submitted.length, count);
});

test("regroup skips a session that is not ready, types nothing and continues with the others", async (t) => {
  for (const [prepare, reason] of [
    [(claude) => (claude.footer = "  ⏵⏵ auto mode on · esc to interrupt"), /is busy/],
    [(claude) => claude.lines.push("✻ Working… (esc to interrupt · 12s)", ""), /is busy/],
    [(claude) => (claude.prompt = "SECRET"), /holds a draft/],
    [(claude) => (claude.copyMode = true), /copy mode/],
    [(claude) => (claude.dialog = "❯ 1. Yes\n  2. No"), /unrecognized prompt/],
    [(claude) => (claude.dialog = QUESTION_DIALOG), /question is waiting for the user's answer/],
    [(claude) => (claude.menu = 2), /shows no Claude prompt/],
    [(claude) => (claude.process.cwd = "/elsewhere"), /identity is ambiguous/],
    [
      (_, state) =>
        (state.questions = [{ id: "q1", crew: "app", session: "app", state: "pending" }]),
      /pending question/,
    ],
  ] as [(claude: FakeClaude, state: FixtureState) => unknown, RegExp][]) {
    const { live, run, state } = workspace(t, ["app", "other"]);
    const [app, other] = [live("app"), live("other")];
    prepare(app, state);
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(regroup, "--all");
    assert.equal(code, 1);
    const [skipped, regrouped] = report.sessions;
    assert.equal(skipped.action, "skipped", String(reason));
    assert.match(skipped.reason, reason);
    assert.deepEqual(codes(report), ["regroup-skipped"]);
    assert.doesNotMatch(JSON.stringify(report), /SECRET/);
    assert.deepEqual(app.submitted, []);
    assert.equal(regrouped.action, "regrouped");
    assert.equal(other.submitted.length, 8);
  }
});

test("a failed step stops the sequence, and the session returns to its working directory", async (t) => {
  for (const [ignored, reason, submitted, stays] of [
    ["/remote-control", /^Disconnect Remote Control: .*menu did not open/, 1],
    ["Up", /^Disconnect Remote Control: The selection .* did not move/, 3],
    ["/rename app", /^Rename the session: Claude did not confirm the name/, 5],
    ["/cd ROOT", /^Move to the group directory: .*did not change its directory/, 6],
    ["RECONNECT", /^Reconnect Remote Control: Claude showed no new registration/, 8],
    ["/cd APP", /^Move to the working directory: .*did not change its directory/, 8, "ROOT"],
  ] as [string, RegExp, number, string?][]) {
    const { cwd, live, root, run } = workspace(t);
    const app = live("app");
    if (ignored === "RECONNECT") {
      app.after = (command) => command.startsWith("/rename") && app.ignored.add("/remote-control");
    } else {
      app.ignored.add(ignored.replace("ROOT", groupDir(root)).replace("APP", cwd("app")));
    }
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(regroup, "--session", "app");
    assert.equal(code, 1);
    assert.deepEqual(codes(report), ["regroup-failed"]);
    const [session] = report.sessions;
    assert.equal(session.action, "failed", ignored);
    assert.match(session.reason, reason);
    const at = stays ? groupDir(root) : cwd("app");
    assert.ok(session.reason.includes(`The session is in ${at}.`), session.reason);
    assert.match(session.reason, /run workspace-kit regroup --session app once it is idle$/);
    assert.equal(app.submitted.length, submitted, app.submitted.join(", "));
    assert.equal(app.process.cwd, at);
    assert.equal(app.menu, null);
    // Another run finishes the work.
    app.ignored.clear();
    app.after = () => {};
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await run(regroup, "--session", "app")).code, 0);
    assert.equal(app.createdIn[app.registration!], groupDir(root));
    assert.equal(app.process.cwd, cwd("app"));
  }
});

test("a reattached registration does not count as a new one", async (t) => {
  const { live, recordFile, run } = workspace(t);
  const app = live("app");
  const old = app.registration!;
  const register = app.register.bind(app);
  app.register = () => register(old);
  const { report } = await run(regroup, "--session", "app");
  assert.equal(report.sessions[0].action, "failed");
  assert.match(report.sessions[0].reason, /no new registration/);
  assert.throws(() => readFileSync(recordFile()), /ENOENT/);
});

test("a wake during the sequence delays the next step", async (t) => {
  const { clock, live, run } = workspace(t);
  const app = live("app");
  const idle = app.footer;
  app.after = (command) => {
    if (command.startsWith("/rename")) {
      app.footer = "  esc to interrupt";
      clock.at(clock.now() + 40000, () => (app.footer = idle));
    }
  };
  assert.equal((await run(regroup, "--session", "app")).code, 0);
  assert.ok(clock.now() >= 40000);
  assert.equal(app.submitted.length, 8);
});

test("a wrapped registration URL is read whole", async (t) => {
  const { live, recordFile, run } = workspace(t);
  const app = live("app");
  app.after = (command) => {
    if (command === "/remote-control" && app.registration) {
      app.lines = app.lines.flatMap((line) =>
        line.includes("session_")
          ? [line.slice(0, 60), line.slice(60, 100), line.slice(100)]
          : line,
      );
    }
  };
  assert.equal((await run(regroup, "--session", "app")).code, 0);
  assert.equal(JSON.parse(readFileSync(recordFile(), "utf8")).registration, app.registration);
});

test("status does not trust a record that the live session may have left", async (t) => {
  const { live, run } = workspace(t);
  const app = live("app");
  await run(regroup, "--session", "app");
  const group = async () => (await run(readStatus, "--session", "app")).report.sessions[0].group;
  assert.equal((await group()).state, "verified");
  // The message has left the scrollback: the process still vouches for the record.
  const { lines } = app;
  app.lines = [];
  assert.equal((await group()).state, "verified");
  app.process.pid = 999;
  assert.equal((await group()).state, "unverified");
  app.process.pid = 101;
  // A later process can have the PID of an earlier one.
  app.process.startTime = "2";
  assert.equal((await group()).state, "unverified");
  app.process.startTime = "1";
  app.lines = [...lines, "  ⎿  Remote Control disconnected."];
  assert.match((await group()).reason, /is disconnected/);
  app.register();
  assert.match((await group()).reason, /no record/);
  app.process.remoteRequested = false;
  assert.equal((await group()).state, "none");
});

test("the caller's own session is regrouped by a detached process once it is idle", async (t) => {
  const { clock, cwd, extra, live, ports, root, run, tmuxCalls } = workspace(t, ["app", "other"]);
  const [app, other] = [live("app"), live("other")];
  extra.processes = [
    { pid: 500, ppid: 501 },
    { pid: 501, ppid: app.process.pid! },
  ];
  ports.pid = 500;
  // An inherited variable does not make another session the caller's.
  ports.env = { ...ports.env, CLAUDE_CODE_SESSION_ID: conversation(1) };
  app.footer = "  esc to interrupt";
  const { code, report } = await run(regroup, "--all");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(
    report.sessions.map(({ action }: any) => action),
    ["scheduled", "regrouped"],
  );
  assert.equal(other.submitted.length, 8);
  assert.deepEqual(app.submitted, []);
  const [scheduled] = tmuxCalls.filter(([name]) => name === "run-shell");
  assert.equal(scheduled![1], "-b");
  const output = join(root, ".workspace-kit/detached-output.log");
  assert.equal(report.detachedOutput, output);
  assert.ok(
    scheduled![2]!.endsWith(
      `'--root' '${root}' 'regroup' '--when-idle' '--session' 'app' >'${output}' 2>&1`,
    ),
  );
  const last = async () => (await run(readStatus, "--session", "app")).report.sessions[0].regroup;
  assert.equal((await last()).action, "scheduled");
  // The detached process waits for the turn to end.
  clock.at(clock.now() + 90000, () => (app.footer = "  ? for shortcuts"));
  const detached = await run(regroup, "--when-idle", "app");
  assert.equal(detached.code, 0, JSON.stringify(detached.report.problems));
  assert.deepEqual(app.submitted, sequence(root, "app", cwd("app")));
  assert.equal((await last()).action, "regrouped");
});

test("a scheduled regroup gives up after its bounded wait and says why", async (t) => {
  const { clock, live, run } = workspace(t);
  const app = live("app");
  app.prompt = "draft";
  const { code, report } = await run(regroup, "--when-idle", "app");
  assert.equal(code, 1);
  assert.match(report.sessions[0].reason, /holds a draft/);
  assert.ok(clock.now() >= 600000 && clock.now() < 610000);
  assert.deepEqual(app.submitted, []);
  const { regroup: last } = (await run(readStatus, "--session", "app")).report.sessions[0];
  assert.equal(last.action, "skipped");
});

test("regroup sets a Codex directory, skips a busy thread and reports Vibe as unsupported", async (t) => {
  const { extra, ports, root, run, state, tmuxCalls } = workspace(t, ["codex", "vibe"]);
  const [codex, vibe] = state.crews as [any, any];
  Object.assign(codex, { codexNativeCwd: root, claudeLaunchCwd: codex.cwd });
  codex.sessions[0].harness = "codex";
  const proof = { conversation: conversation(1), cwd: vibe.cwd, pid: 8, startTime: "5" };
  Object.assign(vibe.sessions[0], { harness: "vibe", frontend: proof });
  let directory = codex.cwd;
  let idle = false;
  const writes: string[] = [];
  ports.codexThreadGroup = async () => ({ directory, idle });
  ports.codexThreadGrouping = async (_socket, target, verify) => {
    verify();
    writes.push(target.nativeCwd);
    directory = target.nativeCwd;
    return "set";
  };
  extra.processes = [
    {
      pid: 7,
      harness: "codex",
      conversation: conversation(0),
      mode: "auto",
      remoteRequested: true,
      cwd: codex.cwd,
    },
  ];
  extra.panes = [
    {
      pane: "%7",
      tmuxSession: "codex-fixture",
      window: "codex",
      name: "codex",
      harness: "codex",
      conversation: conversation(0),
      frontends: extra.processes,
    },
  ];
  const status = (await run(readStatus, "--session", "codex")).report;
  assert.equal(status.sessions[0].group.state, "unverified");
  assert.ok(codes(status).includes("group-unverified"));
  const busy = await run(regroup, "--session", "codex");
  assert.equal(busy.code, 1);
  assert.equal(busy.report.sessions[0].action, "skipped");
  assert.match(busy.report.sessions[0].reason, /not report the conversation as idle/);
  assert.doesNotMatch(busy.report.sessions[0].reason, /busy/);
  assert.deepEqual(writes, []);
  idle = true;
  const set = await run(regroup, "--all");
  assert.equal(set.code, 0, JSON.stringify(set.report));
  assert.equal(set.report.sessions[0].action, "regrouped");
  assert.deepEqual(writes, [root]);
  assert.equal((await run(regroup, "--session", "codex")).report.sessions[0].action, "unchanged");
  assert.equal(writes.length, 1);
  // A launched conversation that stays busy keeps its directory, which start reports.
  const { panes, processes } = extra;
  Object.assign(extra, { panes: [], processes: [] });
  ports.codexThreadGrouping = async () => "deferred";
  const { tmux } = ports;
  ports.tmux = (args) => {
    if (args[0] === "new-session") {
      Object.assign(extra, { panes, processes });
      return "%7";
    }
    return ["show-options", "set-hook"].includes(args[0]!) ? "" : tmux!(args);
  };
  const launched = await run(start, "codex", "--harness", "codex");
  assert.equal(launched.code, 1);
  assert.ok(codes(launched.report).includes("group-unverified"));
  assert.equal(launched.report.sessions[0].group.state, "unverified");
  assert.equal(launched.report.sessions[0].regroup.action, "scheduled");
  assert.match(launched.report.problems.at(-1).message, /A regroup is scheduled/);
  const scheduled = tmuxCalls.filter((args) =>
    args.at(-1)!.includes("'regroup' '--when-idle' '--session' 'codex'"),
  );
  assert.equal(scheduled.length, 1);
  // The regroup that is scheduled covers a repeat while the turn runs.
  const again = await run(start, "codex", "--harness", "codex");
  assert.equal(again.code, 0, JSON.stringify(again.report.problems));
  assert.equal(again.report.sessions[0].group.state, "unverified");
  ports.codexThreadGrouping = async () => {
    throw new Error("no answer");
  };
  const failed = await run(start, "codex", "--harness", "codex");
  assert.deepEqual(failed.report.problems, [
    {
      code: "group-unverified",
      message:
        "the session's group in its app is not verified: no answer. " +
        "Run workspace-kit regroup --session codex",
      subject: "codex",
    },
  ]);
  ports.codexThreadGrouping = async () => "unchanged";
  const { report: verified } = await run(start, "codex", "--harness", "codex");
  assert.deepEqual(verified.sessions[0].group, { state: "verified", directory: root });
  // Its commands run under the app server, so only the thread ID identifies the caller.
  directory = codex.cwd;
  ports.env = { ...ports.env, CODEX_THREAD_ID: conversation(0) };
  assert.equal((await run(regroup, "--session", "codex")).report.sessions[0].action, "scheduled");
});

test("a record of another launch directory does not verify a resumed conversation", async (t) => {
  const { claudes, cwd, launch, root, run, state } = workspace(t);
  state.failures = { app: "conversation-missing" };
  await run(startClaude, "app");
  delete state.failures;
  const old = claudes.app!.registration!;
  claudes.app!.running = false;
  state.crews[0]!.claudeLaunchCwd = cwd("app");
  launch.register = (claude) => claude.register(old);
  const { code, report } = await run(startClaude, "app");
  assert.equal(code, 0, JSON.stringify(report.problems));
  const { createdIn, registration } = claudes.app!;
  assert.notEqual(registration, old);
  assert.equal(createdIn[registration!], cwd("app"));
  // status compares the live record with the launch directory too.
  state.crews[0]!.claudeLaunchCwd = root;
  const { group } = (await run(readStatus, "--session", "app")).report.sessions[0];
  assert.equal(group.state, "unverified");
  assert.equal(group.directory, cwd("app"));
});

test("a second crew leaves the first one's session live, and its next start moves it", async (t) => {
  const { claudes, cwd, run, state, tmuxCalls } = workspace(t);
  state.failures = { app: "conversation-missing" };
  await run(startClaude, "app");
  delete state.failures;
  const old = claudes.app!.registration!;
  // `coordination-kit crew add app/ops`, while the session runs under its name.
  const [first] = state.crews;
  const work = { cwd: cwd("app") };
  state.crews = [
    { ...crew("app/main", { ...work, default: true }), sessions: first!.sessions },
    crew("app/ops", work),
  ];
  const [live] = (await run(readStatus, "--session", "app")).report.sessions;
  assert.deepEqual([live.state, live.crew], ["live", "app/main"]);
  claudes.app!.running = false;
  tmuxCalls.length = 0;
  const { code, report } = await run(start, "app/main");
  assert.equal(code, 0, JSON.stringify(report.problems));
  const { createdIn, registration } = claudes.app!;
  assert.notEqual(registration, old);
  assert.equal(createdIn[registration!], cwd("app"));
  const launch = tmuxCalls.flat().find((text) => text.includes("--resume"));
  assert.ok(launch?.includes(conversation(0)), JSON.stringify(tmuxCalls));
});

test("no menu key reaches the prompt when a message closes the menu", async (t) => {
  const { live, ports, run } = workspace(t);
  const app = live("app");
  const { tmux } = ports;
  ports.tmux = (args) => {
    const text = tmux!(args);
    if (args[0] === "display-message" && app.menu !== null) {
      app.menu = null;
    }
    return text;
  };
  const { report } = await run(regroup, "--session", "app");
  assert.equal(report.sessions[0].action, "failed");
  assert.match(report.sessions[0].reason, /menu changed/);
  assert.deepEqual(app.submitted, ["/remote-control"]);
});

test("regroup finishes for a session that an interrupted command left outside its working directory", async (t) => {
  const reconnect = ["/remote-control", "Up", "Up", "Enter", "/rename app", "/remote-control"];
  for (const [where, prepare, before] of [
    ["root", () => {}, reconnect],
    ["group", () => {}, reconnect],
    [
      "group",
      (app) => {
        app.registration = null;
        app.lines.push("  ⎿  Remote Control disconnected.");
      },
      ["/rename app", "/remote-control"],
    ],
    ["root", (_, record) => record(), []],
    ["group", (_, record) => record(), []],
  ] as [string, (app: FakeClaude, record: () => void) => void, string[]][]) {
    const { cwd, live, recordFile, root, run, sent, tmuxCalls } = workspace(t);
    const app = live("app");
    const at = where === "root" ? root : groupDir(root);
    app.process.cwd = at;
    prepare(app, () => {
      mkdirSync(join(root, ".workspace-kit/session-frontends"), { recursive: true });
      const { pid } = app.process;
      const { registration } = app;
      const record = { registration, directory: root, at: "then", pid, startTime: "1" };
      writeFileSync(recordFile(), JSON.stringify(record));
    });
    for (const [command, ...args] of [
      [readStatus, "--session", "app"],
      [instruct, "--session", "app"],
    ] as [typeof start, ...string[]][]) {
      // eslint-disable-next-line no-await-in-loop
      const { report } = await run(command, ...args);
      const [found] = report.problems.filter(({ subject }: any) => subject === "app");
      assert.equal(found.code, "working-directory-not-reached");
      assert.ok(found.message.includes(at) && found.message.includes(cwd("app")));
    }
    assert.deepEqual(sent, []);
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(regroup, "--session", "app");
    assert.equal(code, 0, JSON.stringify(report.problems));
    const [session] = report.sessions;
    assert.equal(session.action, "regrouped");
    assert.match(session.reason, /moved there/);
    assert.deepEqual(session.group, { state: "verified", directory: root });
    assert.equal(session.startupMessage.state, "sent");
    assert.equal(sent.length, 1);
    assert.deepEqual(app.submitted, [...before, `/cd ${cwd("app")}`]);
    assert.ok(!tmuxCalls.some(([name]) => name === "new-session"));
    // eslint-disable-next-line no-await-in-loop
    const status = (await run(readStatus, "--session", "app")).report.sessions[0];
    assert.equal(status.state, "live");
    assert.equal(status.group.state, "verified");
  }
});

test("start reconnects a session where an interrupted regroup left it", async (t) => {
  const { cwd, live, root, run, sent } = workspace(t);
  const app = live("app");
  app.process.cwd = groupDir(root);
  const { code, report } = await run(start, "app", "--harness", "claude");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(report.sessions[0].group, { state: "verified", directory: root });
  assert.deepEqual(app.submitted, [
    ...["/remote-control", "Up", "Up", "Enter", "/remote-control"],
    `/cd ${cwd("app")}`,
  ]);
  assert.equal(sent.length, 1);
});

test("a recovered session without its instructions is a problem that names the command", async (t) => {
  const { live, ports, root, run } = workspace(t);
  live("app").process.cwd = root;
  const { ck } = ports;
  ports.ck = (dir, args, env) =>
    args[0] === "msg" ? { status: 1, stderr: "store locked" } : ck!(dir, args, env);
  const { code, report } = await run(regroup, "--session", "app");
  assert.equal(code, 1);
  assert.equal(report.sessions[0].action, "regrouped");
  assert.deepEqual(codes(report), ["instructions-not-sent"]);
  assert.match(report.problems[0].message, /workspace-kit instruct --session app$/);
});

test("a session outside its working directory is left there while it is not ready", async (t) => {
  const { clock, cwd, live, root, run, sent } = workspace(t);
  const app = live("app");
  const idle = app.footer;
  app.process.cwd = groupDir(root);
  app.footer = "  esc to interrupt";
  const { report } = await run(regroup, "--session", "app");
  assert.equal(report.sessions[0].action, "skipped");
  assert.match(report.sessions[0].reason, /is busy/);
  assert.deepEqual(app.submitted, []);
  assert.deepEqual(sent, []);
  clock.at(clock.now() + 60000, () => (app.footer = idle));
  assert.equal((await run(regroup, "--when-idle", "app")).code, 0);
  assert.equal(app.process.cwd, cwd("app"));
});

test("regroup excludes the root's instructions in the group directory before it types", async (t) => {
  const { cwd, live, root, run } = workspace(t, ["app", "lib"]);
  const settings = join(groupDir(root), ".claude/settings.json");
  const expected = `{"claudeMdExcludes":["${root}/**"]}`;
  const seen: string[] = [];
  const app = live("app");
  app.after = () => seen.push(readFileSync(settings, "utf8"));
  assert.equal((await run(regroup, "--session", "app")).code, 0);
  assert.equal(app.process.cwd, cwd("app"));
  assert.ok(seen.length > 0 && seen.every((text) => text === expected));
  for (const path of [groupDir(root), join(groupDir(root), ".claude")]) {
    assert.equal(statSync(path).mode & 0o777, 0o700);
  }
  assert.equal(statSync(settings).mode & 0o777, 0o600);
  // Equal content is left alone, and other content is corrected.
  const { ino } = statSync(settings);
  assert.equal((await run(regroup, "--session", "app")).report.sessions[0].action, "unchanged");
  const lib = live("lib");
  assert.equal((await run(regroup, "--session", "lib")).code, 0);
  assert.equal(statSync(settings).ino, ino);
  writeFileSync(settings, "{}");
  lib.register("session_01Other");
  const corrected: string[] = [];
  lib.after = () => corrected.push(readFileSync(settings, "utf8"));
  assert.equal((await run(regroup, "--session", "lib")).report.sessions[0].action, "regrouped");
  assert.ok(corrected.length > 0 && corrected.every((text) => text === expected));
});

test("regroup refuses a group directory that is not its own in the same repository", async (t) => {
  const inside = (path: string) => (dir: string) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), "");
  };
  const linked = (path: string) => (dir: string, other: string) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    symlinkSync(other, join(dir, path));
  };
  for (const [prepare, reason] of [
    [inside("AGENTS.md"), /group\/AGENTS\.md does not belong/],
    [
      inside(".claude/settings.local.json"),
      /group\/\.claude\/settings\.local\.json does not belong/,
    ],
    [linked("."), /group is not an owned directory/],
    [linked(".claude"), /\.claude is not an owned directory/],
    [linked(".claude/settings.json"), /settings\.json is not an owned file/],
    [
      (dir) => {
        mkdirSync(join(dir, ".."), { recursive: true });
        execFileSync("git", ["init", "--quiet", join(dir, "..")]);
      },
      /is not in the Git repository of/,
    ],
  ] as [(dir: string, other: string) => void, RegExp][]) {
    const { cwd, live, root, run } = workspace(t);
    const app = live("app");
    prepare(groupDir(root), cwd("app"));
    // eslint-disable-next-line no-await-in-loop
    const { report } = await run(regroup, "--session", "app");
    assert.equal(report.sessions[0].action, "skipped");
    assert.match(report.sessions[0].reason, reason);
    assert.deepEqual(app.submitted, []);
    assert.deepEqual(readdirSync(cwd("app")), []);
  }
});

test("regroup refuses a root whose path has glob characters", async (t) => {
  const { live, root, run } = workspace(t, ["app"], "[a]*");
  const app = live("app");
  const { report } = await run(regroup, "--session", "app");
  assert.equal(report.sessions[0].action, "skipped");
  assert.match(report.sessions[0].reason, /cannot be moved to .*only letters, digits/);
  assert.deepEqual(app.submitted, []);
  assert.throws(() => statSync(groupDir(root)), /ENOENT/);
});

test("a Codex frontend that waits at a prompt is blocked with that reason everywhere", async (t) => {
  const { extra, ports, run, state } = workspace(t, ["codex"]);
  const [codex] = state.crews as [any];
  codex.sessions[0].harness = "codex";
  const frontend: ProcessInfo = {
    pid: 7,
    harness: "codex",
    conversation: conversation(0),
    mode: "auto",
    remoteRequested: true,
    threadTitleConfigured: true,
    cwd: codex.cwd,
  };
  const pane: Pane = {
    pane: "%7",
    tmuxSession: "codex-fixture",
    window: "codex",
    name: "codex",
    harness: "codex",
    conversation: conversation(0),
    title: "host",
    frontends: [frontend],
  };
  const keys: string[] = [];
  ports.tmux = ([name = ""]) => {
    if (name === "new-session") {
      Object.assign(extra, { panes: [pane], processes: [frontend] });
      return "%7";
    }
    if (name === "send-keys" || name === "if-shell") {
      keys.push(name);
    }
    return name === "capture-pane" ? screen : "";
  };
  let screen = "Do you trust the contents of this directory?";
  for (const [command, ...args] of [
    [start, "codex", "--harness", "codex"],
    [start, "codex", "--harness", "codex"],
    [readStatus, "--session", "codex"],
    [regroup, "--session", "codex"],
  ] as [typeof start, ...string[]][]) {
    // eslint-disable-next-line no-await-in-loop
    const { report } = await run(command, ...args);
    const [found] = report.problems.filter(({ subject }: any) => subject === "codex");
    assert.match(found.message, /Directory-trust prompt is waiting for the user/);
    assert.doesNotMatch(found.message, /undefined/);
  }
  screen = `  This conversation is archived\n  ${conversation(0)}\n\n› 1. Unarchive and resume\n  2. Cancel`;
  const { report } = await run(start, "codex", "--harness", "codex");
  assert.match(
    report.problems[0].message,
    /archived, and Codex asks the user whether to unarchive/,
  );
  assert.deepEqual(keys, []);
});

test("a start that cannot schedule the regroup of a busy session reports why", async (t) => {
  const { launch, root, run, tmuxCalls } = workspace(t);
  launch.register = (claude: FakeClaude) => {
    claude.register();
    claude.footer = "  esc to interrupt";
  };
  rmSync(join(root, "node_modules/@andornaut/workspace-kit"), { recursive: true });
  const { code, report } = await run(startClaude, "app");
  assert.equal(code, 1);
  assert.deepEqual(codes(report), ["regroup-failed", "group-unverified"]);
  assert.match(report.problems[0].message, /^Not scheduled: .*dist\/cli\.js$/);
  assert.equal(report.sessions[0].regroup.action, "failed");
  assert.equal(report.detachedOutput, undefined);
  assert.equal(tmuxCalls.filter(([name]) => name === "run-shell").length, 0);
});
