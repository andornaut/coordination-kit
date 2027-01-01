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
import { dirname, join } from "node:path";

import { test, type TestContext, vi } from "vitest";

import { observeStatus } from "../status.ts";
import { virtualClock } from "../testing/clock.ts";
import { command } from "../testing/command.ts";
import {
  coordinationKit,
  type FixtureState,
  type Message,
  role,
} from "../testing/coordinationKit.ts";
import { CHANNELS_DIALOG, FakeClaude, QUESTION_DIALOG } from "../testing/fakeClaude.ts";
import { installKit } from "../testing/installedKit.ts";
import { writeSettings } from "../testing/settings.ts";
import type { Pane, Ports, ProcessInfo } from "../types.ts";
import type { SessionContext } from "./context.ts";
import { recordEarlierRoots, runDetachedFor } from "./grouping.ts";
import { runInstruct } from "./instruct.ts";
import { marker } from "./plan.ts";
import { runRegroup } from "./regroup.ts";
import { runStart } from "./start.ts";

const regroup = command(runRegroup);
const instruct = command(runInstruct);
const readStatus = command(observeStatus);
const start = command(runStart);
/** start for the Claude sessions of the roles in ARGV. */
const startClaude = command(runStart, "--harness", "claude");
const conversation = (index: number) => `00000000-0000-4000-8000-00000000000${index}`;

/**
 * A workspace with the projects NAMES, each with a Claude session.
 */
function workspace(t: TestContext, names = ["project"], directory = "workspace") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "session-grouping-")));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  const root = join(dir, directory);
  mkdirSync(root);
  installKit(root);
  writeSettings(root, {
    harnesses: { claude: { remoteControl: true } },
  });
  const cwd = (name: string) => join(dir, name);
  const clock = virtualClock();
  const sent: Message[] = [];
  const state: FixtureState = {
    revision: 1,
    root,
    codexControlSocket: "/socket",
    send: (message) => {
      sent.push(message);
      return undefined;
    },
    roles: names.map((name, index) => {
      mkdirSync(cwd(name));
      return role(
        name,
        { cwd: cwd(name) },
        { harness: "claude", conversation: conversation(index) },
      );
    }),
  };
  const claudes: Record<string, FakeClaude> = {};
  const tmuxCalls: string[][] = [];
  let pids = 100;
  /** The session NAME, live in its working directory and registered there. */
  const live = (name: string): FakeClaude => {
    const { cwd: work, sessions: members } = state.roles.find((entry) =>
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
        tmuxSession: "claude",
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
  const ports: Ports = {
    updateHarness: async () => {},
    codexServerStart: () => {},
    codexTrust: async () => true,
    env: { HOME: join(dir, "home") },
    coordination: coordinationKit(state),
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
  };
  const run = (command: typeof start, ...args: string[]) => command(ports, root, args);
  const recordFile = (index = 0) =>
    join(
      root,
      `.coordination-kit/launch/session-frontends/${conversation(index)}.registration.json`,
    );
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
const groupDir = (root: string) => join(root, ".coordination-kit/launch/group");
/** The commands that regroup a session of TITLE in CWD, launched in ROOT. */
const sequence = (root: string, title: string, cwd: string) => [
  "/remote-control",
  "Up",
  "Up",
  "Enter",
  `/cd ${groupDir(root)}`,
  "/remote-control",
  `/rename ${title}`,
  `/cd ${cwd}`,
];

test("start records the registration of a conversation that it creates", async (t) => {
  const { claudes, cwd, recordFile, root, run, state } = workspace(t);
  state.failures = { project: "conversation-missing" };
  const { code, report } = await run(startClaude, "project");
  assert.equal(code, 0, JSON.stringify(report.problems));
  const { process, registration, submitted } = claudes.project!;
  assert.deepEqual(submitted, [`/cd ${cwd("project")}`]);
  assert.equal(report.sessions[0].reason, undefined);
  assert.deepEqual(report.sessions[0].group, { state: "verified", directory: root });
  const { at, ...record } = JSON.parse(readFileSync(recordFile(), "utf8"));
  assert.deepEqual(record, { registration, directory: root, pid: process.pid, startTime: "1" });
  assert.ok(Date.parse(at) >= 0);
  assert.equal(statSync(recordFile()).mode & 0o777, 0o600);
  const status = (await run(readStatus, "--name", "project")).report;
  assert.deepEqual(status.sessions[0].group, { state: "verified", directory: root });
  assert.ok(!codes(status).includes("group-unverified"));
});

test("start reconnects a resumed conversation without a record, and later trusts the record", async (t) => {
  const { claudes, cwd, launch, root, run, sent } = workspace(t);
  // Claude reattaches a resumed conversation to its registration.
  launch.register = (claude) => claude.register("session_01Old");
  const first = await run(startClaude, "project");
  assert.equal(first.code, 0, JSON.stringify(first.report.problems));
  const { createdIn, registration, submitted } = claudes.project!;
  assert.deepEqual(submitted, [
    "/remote-control",
    "Up",
    "Up",
    "Enter",
    "/remote-control",
    "/rename project",
    `/cd ${cwd("project")}`,
  ]);
  assert.notEqual(registration, "session_01Old");
  assert.equal(createdIn[registration!], root);
  assert.equal(sent.length, 1);
  claudes.project!.running = false;
  launch.register = (claude) => claude.register(registration!);
  const second = await run(startClaude, "project");
  assert.equal(second.code, 0);
  assert.deepEqual(claudes.project!.submitted, [`/cd ${cwd("project")}`]);
  assert.equal(
    (await run(readStatus, "--name", "project")).report.sessions[0].group.state,
    "verified",
  );
});

test("start reconnects a session that works in the root there, without a move", async (t) => {
  const { claudes, root, run, sent, state } = workspace(t);
  state.roles[0]!.cwd = root;
  const { code, report } = await run(startClaude, "project");
  assert.equal(code, 0, JSON.stringify(report.problems));
  const { createdIn, registration, submitted } = claudes.project!;
  assert.deepEqual(submitted, [
    "/remote-control",
    "Up",
    "Up",
    "Enter",
    "/remote-control",
    "/rename project",
  ]);
  assert.equal(createdIn[registration!], root);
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
    const { code, report } = await run(startClaude, "project");
    assert.equal(code, 1);
    assert.deepEqual(codes(report), ["group-unverified"]);
    assert.match(report.problems[0].message, reason);
    const busy = claudes.project!.footer.includes("interrupt");
    assert.match(
      report.problems[0].message,
      busy
        ? /A regroup is scheduled for when the session is idle$/
        : /session regroup project --harness claude$/,
    );
    assert.equal(report.sessions[0].regroup?.action, busy ? "scheduled" : undefined);
    const scheduled = tmuxCalls.filter(([name]) => name === "run-shell");
    assert.equal(scheduled.length, busy ? 1 : 0);
    assert.equal(report.sessions[0].state, "live");
    assert.equal(claudes.project!.process.cwd, cwd("project"));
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

test("regroup gives sessions a new registration in the root, once", async (t) => {
  const { cwd, live, root, run, state, tmuxCalls } = workspace(t, ["project", "tools"]);
  state.roles[1]!.cwd = root;
  const stopped = await run(regroup, "--name", "project");
  assert.deepEqual([stopped.code, stopped.report.schema], [0, 6]);
  assert.deepEqual(
    [stopped.report.sessions[0].action, stopped.report.sessions[0].reason],
    ["unchanged", "The session does not run"],
  );
  const [project, tools] = [live("project"), live("tools")];
  const before = [project.registration, tools.registration];
  const unverified = (await run(readStatus, "--name", "project", "--name", "tools")).report;
  assert.equal(codes(unverified).filter((code) => code === "group-unverified").length, 2);
  const { code, report } = await run(regroup, "--all");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(
    report.sessions.map(({ action, group, name }: any) => [name, action, group]),
    [
      ["project", "regrouped", { state: "verified", directory: root }],
      ["tools", "regrouped", { state: "verified", directory: root }],
    ],
  );
  assert.deepEqual(project.submitted, sequence(root, "project", cwd("project")));
  assert.deepEqual(
    tools.submitted,
    sequence(root, "tools", root).filter((command) => !command.startsWith("/cd")),
  );
  assert.equal(project.createdIn[project.registration!], groupDir(root));
  assert.equal(statSync(groupDir(root)).mode & 0o777, 0o700);
  assert.notDeepEqual([project.registration, tools.registration], before);
  assert.equal(project.process.cwd, cwd("project"));
  // It reads and types only: no launch, stop or restart.
  assert.deepEqual([...new Set(tmuxCalls.map(([name]) => name))].toSorted(), [
    "capture-pane",
    "display-message",
    "if-shell",
  ]);
  const count = project.submitted.length;
  const again = await run(regroup, "--name", "project");
  assert.equal(again.code, 0);
  assert.equal(again.report.sessions[0].action, "unchanged");
  assert.equal(project.submitted.length, count);
});

test("regroup skips a session that is not ready, types nothing and continues with the others", async (t) => {
  for (const [prepare, reason] of [
    [(claude) => (claude.footer = "  ⏵⏵ auto mode on · esc to interrupt"), /is busy/],
    [(claude) => claude.lines.push("● Metamorphosing… (12s · thinking)", ""), /is busy/],
    [(claude) => (claude.prompt = "SECRET"), /holds a draft/],
    [(claude) => (claude.copyMode = true), /copy mode/],
    [(claude) => (claude.dialog = "❯ 1. Yes\n  2. No"), /unrecognized prompt/],
    [(claude) => (claude.dialog = QUESTION_DIALOG), /question is waiting for the user's answer/],
    [(claude) => (claude.menu = 2), /shows no Claude prompt/],
    [(claude) => (claude.process.cwd = "/elsewhere"), /identity is ambiguous/],
    [
      (_, state) =>
        (state.store = { pendingQuestions: [{ address: "project", session: "project" }] }),
      /pending question/,
    ],
  ] as [(claude: FakeClaude, state: FixtureState) => unknown, RegExp][]) {
    const { live, run, state } = workspace(t, ["project", "second"]);
    const [project, second] = [live("project"), live("second")];
    prepare(project, state);
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(regroup, "--all");
    assert.equal(code, 1);
    const [skipped, regrouped] = report.sessions;
    assert.equal(skipped.action, "skipped", String(reason));
    assert.match(skipped.reason, reason);
    assert.deepEqual(codes(report), ["regroup-skipped"]);
    assert.doesNotMatch(JSON.stringify(report), /SECRET/);
    assert.deepEqual(project.submitted, []);
    assert.equal(regrouped.action, "regrouped");
    assert.equal(second.submitted.length, 8);
  }
});

test("a failed step stops the sequence, and the session returns to its working directory", async (t) => {
  for (const [ignored, reason, submitted, stays] of [
    ["/remote-control", /^Disconnect Remote Control: .*menu did not open/, 1],
    ["Up", /^Disconnect Remote Control: The selection .* did not move/, 3],
    ["/cd ROOT", /^Move to the group directory: .*did not change its directory/, 5],
    ["RECONNECT", /^Reconnect Remote Control: Claude showed no new registration/, 7],
    ["/cd PROJECT", /^Move to the working directory: .*did not change its directory/, 8, "ROOT"],
  ] as [string, RegExp, number, string?][]) {
    const { cwd, live, root, run } = workspace(t);
    const project = live("project");
    if (ignored === "RECONNECT") {
      project.after = (command) =>
        command.startsWith("/cd") && project.ignored.add("/remote-control");
    } else {
      project.ignored.add(
        ignored.replace("ROOT", groupDir(root)).replace("PROJECT", cwd("project")),
      );
    }
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(regroup, "--name", "project");
    assert.equal(code, 1);
    assert.deepEqual(codes(report), ["regroup-failed"]);
    const [session] = report.sessions;
    assert.equal(session.action, "failed", ignored);
    assert.match(session.reason, reason);
    const at = stays ? groupDir(root) : cwd("project");
    assert.ok(session.reason.includes(`The session is in ${at}.`), session.reason);
    assert.match(session.reason, /run session regroup project --harness claude once it is idle$/);
    assert.equal(project.submitted.length, submitted, project.submitted.join(", "));
    assert.equal(project.process.cwd, at);
    assert.equal(project.menu, null);
    // Another run finishes the work.
    project.ignored.clear();
    project.after = () => {};
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await run(regroup, "--name", "project")).code, 0);
    assert.equal(project.createdIn[project.registration!], groupDir(root));
    assert.equal(project.process.cwd, cwd("project"));
  }
});

test("a failed rename is reported, and the new registration stays", async (t) => {
  const { claudes, cwd, launch, live, root, run } = workspace(t, ["project", "second"]);
  const project = live("project");
  project.ignored.add("/rename project");
  const failed = await run(regroup, "--name", "project");
  assert.equal(failed.code, 1);
  assert.deepEqual(codes(failed.report), ["regroup-failed"]);
  const reason =
    /^Rename the session: Claude did not confirm the name\. .* type \/rename project in the session/;
  assert.match(failed.report.problems[0].message, reason);
  assert.deepEqual(failed.report.sessions[0].group, { state: "verified", directory: root });
  assert.deepEqual(project.submitted, sequence(root, "project", cwd("project")));
  const again = (await run(regroup, "--name", "project")).report.sessions[0];
  assert.equal(again.action, "unchanged");
  // A start reports it too.
  launch.register = (claude) => {
    claude.register();
    claude.ignored.add("/rename second");
  };
  const started = await run(startClaude, "second");
  assert.equal(started.code, 1);
  assert.deepEqual(codes(started.report), ["regroup-failed"]);
  assert.equal(started.report.sessions[0].group.state, "verified");
  assert.equal(claudes.second!.process.cwd, cwd("second"));
});

test("a reattached registration does not count as a new one", async (t) => {
  const { live, recordFile, run } = workspace(t);
  const project = live("project");
  const old = project.registration!;
  const register = project.register.bind(project);
  project.register = () => register(old);
  const { report } = await run(regroup, "--name", "project");
  assert.equal(report.sessions[0].action, "failed");
  assert.match(report.sessions[0].reason, /no new registration/);
  assert.throws(() => readFileSync(recordFile()), /ENOENT/);
});

test("a wake during the sequence delays the next step", async (t) => {
  const { clock, live, run } = workspace(t);
  const project = live("project");
  const idle = project.footer;
  project.after = (command) => {
    if (command.startsWith("/rename")) {
      project.footer = "  esc to interrupt";
      clock.at(clock.now() + 40000, () => (project.footer = idle));
    }
  };
  assert.equal((await run(regroup, "--name", "project")).code, 0);
  assert.ok(clock.now() >= 40000);
  assert.equal(project.submitted.length, 8);
});

test("a wrapped registration URL is read whole", async (t) => {
  const { live, recordFile, run } = workspace(t);
  const project = live("project");
  project.after = (command) => {
    if (command === "/remote-control" && project.registration) {
      project.lines = project.lines.flatMap((line) =>
        line.includes("session_")
          ? [line.slice(0, 60), line.slice(60, 100), line.slice(100)]
          : line,
      );
    }
  };
  assert.equal((await run(regroup, "--name", "project")).code, 0);
  assert.equal(JSON.parse(readFileSync(recordFile(), "utf8")).registration, project.registration);
});

test("status does not trust a record that the live session may have left", async (t) => {
  const { live, run } = workspace(t);
  const project = live("project");
  await run(regroup, "--name", "project");
  const group = async () => (await run(readStatus, "--name", "project")).report.sessions[0].group;
  assert.equal((await group()).state, "verified");
  // The message has left the scrollback: the process still vouches for the record.
  const { lines } = project;
  project.lines = [];
  assert.equal((await group()).state, "verified");
  project.process.pid = 999;
  assert.equal((await group()).state, "unverified");
  project.process.pid = 101;
  // A later process can have the PID of an earlier one.
  project.process.startTime = "2";
  assert.equal((await group()).state, "unverified");
  project.process.startTime = "1";
  project.lines = [...lines, "  ⎿  Remote Control disconnected."];
  assert.match((await group()).reason, /is disconnected/);
  project.register();
  assert.match((await group()).reason, /is not recorded/);
  project.process.remoteRequested = false;
  assert.equal((await group()).state, "none");
});

test("the caller's own session is regrouped by a detached process once it is idle", async (t) => {
  const { clock, cwd, extra, live, ports, root, run, tmuxCalls } = workspace(t, [
    "project",
    "second",
  ]);
  const [project, second] = [live("project"), live("second")];
  extra.processes = [
    { pid: 500, ppid: 501 },
    { pid: 501, ppid: project.process.pid! },
  ];
  ports.pid = 500;
  // An inherited variable does not make another session the caller's.
  ports.env = { ...ports.env, CLAUDE_CODE_SESSION_ID: conversation(1) };
  project.footer = "  esc to interrupt";
  const { code, report } = await run(regroup, "--all");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(
    report.sessions.map(({ action }: any) => action),
    ["scheduled", "regrouped"],
  );
  assert.equal(second.submitted.length, 8);
  assert.deepEqual(project.submitted, []);
  const [scheduled] = tmuxCalls.filter(([name]) => name === "run-shell");
  assert.equal(scheduled![1], "-b");
  const output = join(root, ".coordination-kit/launch/detached-output.log");
  assert.equal(report.detachedOutput, output);
  assert.ok(
    scheduled![2]!.endsWith(
      `--workspace ${root} session regroup project --harness claude >${output} 2>&1`,
    ),
  );
  const last = async () => (await run(readStatus, "--name", "project")).report.sessions[0].regroup;
  assert.equal((await last()).action, "scheduled");
  // The detached process waits for the turn to end, but not for a background job, which goes on.
  clock.at(clock.now() + 90000, () => (project.footer = "  ⏵⏵ auto mode on · 1 shell"));
  ports.pid = 1;
  const detached = await run(regroup, "project");
  assert.equal(detached.code, 0, JSON.stringify(detached.report.problems));
  assert.deepEqual(project.submitted, sequence(root, "project", cwd("project")));
  assert.equal((await last()).action, "regrouped");
});

test("regroup gives up after its bounded wait and says why", async (t) => {
  const { clock, live, run } = workspace(t);
  const project = live("project");
  project.prompt = "draft";
  const { code, report } = await run(regroup, "project");
  assert.equal(code, 1);
  assert.match(report.sessions[0].reason, /holds a draft/);
  assert.ok(clock.now() >= 600000 && clock.now() < 610000);
  assert.deepEqual(project.submitted, []);
  const { regroup: last } = (await run(readStatus, "--name", "project")).report.sessions[0];
  assert.equal(last.action, "skipped");
});

test("regroup sets a Codex directory, skips a busy thread and reports Vibe as unsupported", async (t) => {
  const { extra, ports, root, run, state, tmuxCalls } = workspace(t, ["codex", "vibe"]);
  const [codex, vibe] = state.roles as [any, any];
  codex.sessions[0].harness = "codex";
  const vibeProcess: ProcessInfo = {
    conversation: conversation(1),
    cwd: vibe.cwd,
    pid: 8,
    startTime: "5",
    harness: "vibe",
    mode: "auto",
    remoteRequested: false,
  };
  const vibeGroup = {
    state: "unsupported",
    directory: null,
    reason: "Vibe has no session groups",
  } as const;
  Object.assign(vibe.sessions[0], { harness: "vibe" });
  let directory = codex.cwd;
  let idle = false;
  const writes: string[] = [];
  ports.codexThreadGroup = async () => ({ directory, idle });
  recordEarlierRoots(root, ["/first"], "earlier-roots");
  recordEarlierRoots(root, ["/second"], "project-roots");
  ports.codexThreadGrouping = async (_socket, target, verify) => {
    assert.deepEqual(target.earlierRoots, ["/first", "/second"]);
    verify();
    writes.push(target.root);
    directory = target.root;
    return "set";
  };
  const codexProcess: ProcessInfo = {
    pid: 7,
    harness: "codex",
    conversation: conversation(0),
    mode: "auto",
    remoteRequested: true,
    cwd: codex.cwd,
  };
  extra.processes = [codexProcess, vibeProcess];
  extra.panes = [
    {
      pane: "%7",
      tmuxSession: "codex",
      window: "codex",
      name: "codex",
      harness: "codex",
      conversation: conversation(0),
      frontends: [codexProcess],
    },
    {
      pane: "%8",
      tmuxSession: "vibe",
      window: "vibe",
      name: "vibe",
      harness: "vibe",
      conversation: conversation(1),
      marker: marker("vibe", "vibe", conversation(1)),
      frontends: [vibeProcess],
    },
  ];
  const { tmux } = ports;
  ports.tmux = (args) =>
    args[0] === "capture-pane"
      ? ""
      : args.some((arg) => arg.startsWith("#{pane_in_mode}"))
        ? "0 1 8\n────────\n› \n────────"
        : tmux!(args);
  const status = (await run(readStatus, "--name", "codex", "--name", "vibe")).report;
  assert.equal(status.sessions[0].group.state, "unverified");
  assert.equal(status.sessions[1].state, "live");
  assert.deepEqual(status.sessions[1].group, vibeGroup);
  assert.ok(codes(status).includes("group-unverified"));
  const busy = await run(regroup, "--name", "codex");
  assert.equal(busy.code, 1);
  assert.equal(busy.report.sessions[0].action, "skipped");
  assert.match(busy.report.sessions[0].reason, /not report the conversation as idle/);
  assert.deepEqual(writes, []);
  idle = true;
  const set = await run(regroup, "--all");
  assert.equal(set.code, 0, JSON.stringify(set.report));
  assert.equal(set.report.sessions[0].action, "regrouped");
  assert.equal(set.report.sessions[1].action, "unchanged");
  assert.deepEqual(set.report.sessions[1].group, vibeGroup);
  assert.deepEqual(writes, [root]);
  assert.equal((await run(regroup, "--name", "codex")).report.sessions[0].action, "unchanged");
  assert.equal(writes.length, 1);
  // A launched conversation that stays busy keeps its directory, which start reports.
  const { panes, processes } = extra;
  Object.assign(extra, { panes: [], processes: [] });
  ports.codexThreadGrouping = async () => "deferred";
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
    args.at(-1)!.includes("session regroup codex --harness codex"),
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
        "Run session regroup codex --harness codex",
      subject: "codex (codex)",
    },
  ]);
  ports.codexThreadGrouping = async () => "unchanged";
  const { report: verified } = await run(start, "codex", "--harness", "codex");
  assert.deepEqual(verified.sessions[0].group, { state: "verified", directory: root });
  // Its commands run under the app server, so only the thread ID identifies the caller.
  directory = codex.cwd;
  ports.env = { ...ports.env, CODEX_THREAD_ID: conversation(0) };
  assert.equal((await run(regroup, "--name", "codex")).report.sessions[0].action, "scheduled");
  // A subagent has a thread of its own, whose rollout names the one that spawned it.
  const child = "01900000-0000-7000-8000-0000000000a1";
  const day = join(ports.env!.HOME!, ".codex/sessions/2024/06/10");
  mkdirSync(day, { recursive: true });
  const source = { subagent: { thread_spawn: { parent_thread_id: conversation(0) } } };
  writeFileSync(
    join(day, `rollout-2024-06-10T02-35-18-${child}.jsonl`),
    JSON.stringify({ payload: { id: child, source }, type: "session_meta" }),
  );
  ports.env = { ...ports.env, CODEX_THREAD_ID: child };
  assert.equal((await run(regroup, "--name", "codex")).report.sessions[0].action, "scheduled");
});

test("a session that registered in its project's directory is moved under the workspace", async (t) => {
  for (const command of ["regroup", "start"] as const) {
    const { claudes, cwd, launch, live, recordFile, root, run, state, tmuxCalls } = workspace(t);
    const work = cwd("project");
    state.roles = [
      {
        ...role("project/main", { base: "project", cwd: work }),
        sessions: state.roles[0]!.sessions,
      },
      role("project/ops", { cwd: work }),
    ];
    const old = live("project");
    const { registration } = old;
    const { pid, startTime } = old.process;
    mkdirSync(dirname(recordFile()), { mode: 0o700, recursive: true });
    const record = {
      registration,
      directory: work,
      at: "2026-01-01T00:00:00.000Z",
      pid,
      startTime,
    };
    writeFileSync(recordFile(), JSON.stringify(record), { mode: 0o600 });
    const launches = () => tmuxCalls.filter(([name]) => name === "new-session");
    // eslint-disable-next-line no-await-in-loop
    const status = (await run(readStatus, "--name", "project")).report;
    assert.deepEqual(
      [status.sessions[0].state, status.sessions[0].group],
      [
        "live",
        { state: "unverified", directory: work, reason: `The session registered in ${work}` },
      ],
    );
    assert.deepEqual(codes(status), ["group-unverified"]);
    // eslint-disable-next-line no-await-in-loop
    const kept = (await run(startClaude, "project/main")).report;
    assert.deepEqual([kept.sessions[0].action, kept.sessions[0].state], ["kept", "live"]);
    assert.deepEqual([launches(), old.submitted], [[], []]);
    if (command === "regroup") {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await run(regroup, "project/main")).code, 0);
      assert.deepEqual(old.submitted, sequence(root, "project", work));
    } else {
      // What a restart does: Claude reattaches the conversation to its earlier registration.
      old.running = false;
      launch.register = (claude) => claude.register(registration!);
      // eslint-disable-next-line no-await-in-loop
      const { code, report } = await run(startClaude, "project/main");
      assert.equal(code, 0, JSON.stringify(report.problems));
      assert.equal(launches().length, 1);
      assert.ok(
        launches()[0]!
          .at(-1)!
          .includes(`--resume ${conversation(0)}`),
      );
    }
    const { createdIn, process, registration: corrected } = claudes.project!;
    assert.notEqual(corrected, registration);
    assert.equal(createdIn[corrected!], command === "regroup" ? groupDir(root) : root);
    assert.equal(process.cwd, work);
    // eslint-disable-next-line no-await-in-loop
    const { group } = (await run(readStatus, "--name", "project")).report.sessions[0];
    assert.deepEqual(group, { state: "verified", directory: root });
  }
});

test("no menu key reaches the prompt when a message closes the menu", async (t) => {
  const { live, ports, run } = workspace(t);
  const project = live("project");
  const { tmux } = ports;
  ports.tmux = (args) => {
    const text = tmux!(args);
    if (args[0] === "display-message" && project.menu !== null) {
      project.menu = null;
    }
    return text;
  };
  const { report } = await run(regroup, "--name", "project");
  assert.equal(report.sessions[0].action, "failed");
  assert.match(report.sessions[0].reason, /menu changed/);
  assert.deepEqual(project.submitted, ["/remote-control"]);
});

test("regroup finishes for a session that an interrupted command left outside its working directory", async (t) => {
  const reconnect = ["/remote-control", "Up", "Up", "Enter", "/remote-control", "/rename project"];
  for (const [where, prepare, before] of [
    ["root", () => {}, reconnect],
    ["group", () => {}, reconnect],
    [
      "group",
      (project) => {
        project.registration = null;
        project.lines.push("  ⎿  Remote Control disconnected.");
      },
      ["/remote-control", "/rename project"],
    ],
    ["root", (_, record) => record(), []],
    ["group", (_, record) => record(), []],
  ] as [string, (project: FakeClaude, record: () => void) => void, string[]][]) {
    const { cwd, live, recordFile, root, run, sent, tmuxCalls } = workspace(t);
    const project = live("project");
    const at = where === "root" ? root : groupDir(root);
    project.process.cwd = at;
    prepare(project, () => {
      mkdirSync(join(root, ".coordination-kit/launch/session-frontends"), { recursive: true });
      const { pid } = project.process;
      const { registration } = project;
      const record = { registration, directory: root, at: "then", pid, startTime: "1" };
      writeFileSync(recordFile(), JSON.stringify(record));
    });
    for (const [command, ...args] of [
      [readStatus, "--name", "project"],
      [instruct, "--name", "project"],
    ] as [typeof start, ...string[]][]) {
      // eslint-disable-next-line no-await-in-loop
      const { report } = await run(command, ...args);
      const [found] = report.problems.filter(({ subject }: any) => subject === "project (claude)");
      assert.equal(found.code, "working-directory-not-reached");
      assert.ok(found.message.includes(at) && found.message.includes(cwd("project")));
    }
    assert.deepEqual(sent, []);
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(regroup, "--name", "project");
    assert.equal(code, 0, JSON.stringify(report.problems));
    const [session] = report.sessions;
    assert.equal(session.action, "regrouped");
    assert.match(session.reason, /moved there/);
    assert.deepEqual(session.group, { state: "verified", directory: root });
    assert.equal(session.startupMessage.state, "sent");
    assert.equal(sent.length, 1);
    assert.deepEqual(project.submitted, [...before, `/cd ${cwd("project")}`]);
    assert.ok(!tmuxCalls.some(([name]) => name === "new-session"));
    // eslint-disable-next-line no-await-in-loop
    const status = (await run(readStatus, "--name", "project")).report.sessions[0];
    assert.equal(status.state, "live");
    assert.equal(status.group.state, "verified");
  }
});

test("start reconnects a session where an interrupted regroup left it", async (t) => {
  const { cwd, live, root, run, sent } = workspace(t);
  const project = live("project");
  project.process.cwd = groupDir(root);
  const { code, report } = await run(start, "project", "--harness", "claude");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(report.sessions[0].group, { state: "verified", directory: root });
  assert.deepEqual(project.submitted, [
    ...["/remote-control", "Up", "Up", "Enter", "/remote-control", "/rename project"],
    `/cd ${cwd("project")}`,
  ]);
  assert.equal(sent.length, 1);
});

test("a recovered session without its instructions is a problem that names the command", async (t) => {
  const { live, ports, root, run } = workspace(t);
  live("project").process.cwd = root;
  ports.coordination.sendMessage = async () => {
    throw new Error("store locked");
  };
  const { code, report } = await run(regroup, "--name", "project");
  assert.equal(code, 1);
  assert.equal(report.sessions[0].action, "regrouped");
  assert.deepEqual(codes(report), ["instructions-not-sent"]);
  assert.match(report.problems[0].message, /session instruct project --harness claude$/);
});

test("a session outside its working directory is left there while it is not ready", async (t) => {
  const { clock, cwd, live, root, run, sent } = workspace(t);
  const project = live("project");
  const idle = project.footer;
  project.process.cwd = groupDir(root);
  project.footer = "  esc to interrupt";
  const { report } = await run(regroup, "--name", "project");
  assert.equal(report.sessions[0].action, "skipped");
  assert.match(report.sessions[0].reason, /^Still busy after 10 minutes: .*is busy$/);
  assert.deepEqual(project.submitted, []);
  assert.deepEqual(sent, []);
  clock.at(clock.now() + 60000, () => (project.footer = idle));
  assert.equal((await run(regroup, "project")).code, 0);
  assert.equal(project.process.cwd, cwd("project"));
});

test("regroup excludes the root's instructions in the group directory before it types", async (t) => {
  const { cwd, live, root, run } = workspace(t, ["project", "tools"]);
  const settings = join(groupDir(root), ".claude/settings.json");
  const expected = `{"claudeMdExcludes":["${root}/**"]}`;
  const seen: string[] = [];
  const project = live("project");
  project.after = () => seen.push(readFileSync(settings, "utf8"));
  assert.equal((await run(regroup, "--name", "project")).code, 0);
  assert.equal(project.process.cwd, cwd("project"));
  assert.ok(seen.length > 0 && seen.every((text) => text === expected));
  for (const path of [groupDir(root), join(groupDir(root), ".claude")]) {
    assert.equal(statSync(path).mode & 0o777, 0o700);
  }
  assert.equal(statSync(settings).mode & 0o777, 0o600);
  // Equal content is left alone, and other content is corrected.
  const { ino } = statSync(settings);
  assert.equal((await run(regroup, "--name", "project")).report.sessions[0].action, "unchanged");
  const tools = live("tools");
  assert.equal((await run(regroup, "--name", "tools")).code, 0);
  assert.equal(statSync(settings).ino, ino);
  writeFileSync(settings, "{}");
  tools.register("session_01Other");
  const corrected: string[] = [];
  tools.after = () => corrected.push(readFileSync(settings, "utf8"));
  assert.equal((await run(regroup, "--name", "tools")).report.sessions[0].action, "regrouped");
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
    const project = live("project");
    prepare(groupDir(root), cwd("project"));
    // eslint-disable-next-line no-await-in-loop
    const { report } = await run(regroup, "--name", "project");
    assert.equal(report.sessions[0].action, "skipped");
    assert.match(report.sessions[0].reason, reason);
    assert.deepEqual(project.submitted, []);
    assert.deepEqual(readdirSync(cwd("project")), []);
  }
});

test("regroup refuses a root whose path has glob characters", async (t) => {
  const { live, root, run } = workspace(t, ["project"], "[a]*");
  const project = live("project");
  const { report } = await run(regroup, "--name", "project");
  assert.equal(report.sessions[0].action, "skipped");
  assert.match(report.sessions[0].reason, /cannot be moved to .*only letters, digits/);
  assert.deepEqual(project.submitted, []);
  assert.throws(() => statSync(groupDir(root)), /ENOENT/);
});

test("a Codex frontend that waits at a prompt is blocked with that reason everywhere", async (t) => {
  const { extra, ports, run, state } = workspace(t, ["codex"]);
  const [codex] = state.roles as [any];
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
    tmuxSession: "codex",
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
    [readStatus, "--name", "codex"],
    [regroup, "--name", "codex"],
  ] as [typeof start, ...string[]][]) {
    // eslint-disable-next-line no-await-in-loop
    const { report } = await run(command, ...args);
    const [found] = report.problems.filter(({ subject }: any) => subject === "codex (codex)");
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
    // The copy goes away after the launch, which needs it too.
    rmSync(join(root, "node_modules/@andornaut/coordination-kit"), { recursive: true });
  };
  const { code, report } = await run(startClaude, "project");
  assert.equal(code, 1);
  assert.deepEqual(codes(report), ["regroup-failed", "group-unverified"]);
  assert.match(report.problems[0].message, /^Not scheduled: the CLI that would run is missing/);
  assert.equal(report.sessions[0].regroup.action, "failed");
  assert.equal(report.detachedOutput, undefined);
  assert.equal(tmuxCalls.filter(([name]) => name === "run-shell").length, 0);
});

test("a detached stop runs without tmux, as where every session is in Pi Roam", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "session-detached-"));
  t.onTestFinished(() => rmSync(root, { recursive: true }));
  const entry = join(root, "cli.js");
  writeFileSync(entry, "console.log(process.argv.slice(4).join(' '));");
  const tmux = () => {
    throw Object.assign(new Error("tmux is not installed"), { code: "ENOENT" });
  };
  const sessions = { one: { address: "one", harness: "pi-roam" } };
  const context = { ports: { entry, tmux }, sessionList: { root, sessions } };
  const output = runDetachedFor(context as unknown as SessionContext, "stop", "one");
  await vi.waitFor(
    () => assert.equal(readFileSync(output, "utf8"), "session stop one --harness pi-roam\n"),
    { timeout: 5000 },
  );
});
