import assert from "node:assert/strict";
import { rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import { lastAct } from "../../adapters/shared/kitAct.ts";
import { CodexUnreachable } from "../codex/threadName.ts";
import { command } from "../testing/command.ts";
import { role } from "../testing/coordinationKit.ts";
import { installKit } from "../testing/installedKit.ts";
import { codes, type Frontend, id, SOCKET, workspace } from "../testing/workspace.ts";
import type { ProcessInfo } from "../types.ts";
import { actWaitSeconds, showsTurn } from "./idle.ts";
import { runRestart } from "./restart.ts";
import { runStart } from "./start.ts";
import { runStop } from "./stop.ts";
import { withLifecycleLock } from "./workspaceLifecycle.ts";

const start = command(runStart);
const stop = command(runStop);
const restart = command(runRestart);

/** Two Claude sessions and one Codex session that run in one working directory. */
async function running(t: TestContext, settings: Record<string, unknown> = {}) {
  const world = workspace(
    t,
    (dir) => [
      role(
        "ada",
        { cwd: join(dir, "ada") },
        { harness: "claude", conversation: id(1) },
        { harness: "claude", conversation: id(2) },
        { harness: "codex", conversation: id(3) },
      ),
    ],
    settings,
  );
  for (const harness of ["claude", "codex"]) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await world.run(start, "ada", "--harness", harness)).code, 0);
  }
  world.frontends.forEach(({ received }) => received.splice(0));
  world.tmuxCalls.length = 0;
  return { ...world, began: world.clock.now() };
}

test("stop exits only the selected session of a shared working directory, and start resumes it", async (t) => {
  const { frontend, frontends, launches, run, signals, state } = await running(t);
  const members = structuredClone(state.roles[0]!.sessions);
  const { code, report } = await run(stop, "--name", "ada-2");
  assert.equal(code, 0);
  assert.deepEqual(report, {
    schema: 7,
    ok: true,
    sessions: [
      {
        name: "ada-2",
        address: "ada",
        harness: "claude",
        state: "stopped",
        endedBy: "exit",
        paneClosed: true,
      },
    ],
    runner: null,
    wakes: null,
    problems: [],
    warnings: [],
  });
  assert.deepEqual(frontend("ada-2").received, ["C-d", "C-d"]);
  assert.deepEqual(
    frontends.map((found) => found.running),
    [true, false, true],
  );
  assert.deepEqual([frontend("ada").received, frontend("ada-3").received, signals], [[], [], []]);
  assert.deepEqual(state.roles[0]!.sessions, members, "the membership stays");
  assert.equal((await run(stop, "--name", "ada-2")).report.sessions[0].action, "already-stopped");
  assert.equal((await run(start, "--harness", "claude")).code, 0);
  assert.equal(launches().length, 1);
  assert.match(launches()[0]!.at(-1)!, new RegExp(` --resume ${id(2)} `));
});

test("stop ends each session once it is idle, names those it waits for and leaves a busy one", async (t) => {
  const { began, clock, frontend, ports, root, run } = await running(t);
  const [first, second] = [frontend("ada"), frontend("ada-2")];
  first.busy = true;
  second.busy = true;
  const notices: string[] = [];
  ports.notice = (line) => notices.push(line);
  let atFive: boolean[] = [];
  clock.at(began + 5000, () => {
    atFive = [first.running, second.running, frontend("ada-3").running];
    assert.deepEqual(notices, []);
  });
  let locked = "";
  clock.at(began + 10000, () => {
    locked = withLifecycleLock({ stateDir: join(root, ".coordination-kit/launch") }, () => "free");
  });
  clock.at(began + 20000, () => (first.busy = false));
  const { code, report } = await run(stop, "ada");
  assert.equal(code, 1);
  assert.deepEqual(atFive, [true, true, false]);
  assert.equal(locked, "free", "a wait does not hold the lock");
  const notice = "waiting for ada (claude): The session is busy";
  assert.deepEqual(notices, [notice, notice]);
  assert.deepEqual(
    report.sessions.map(({ endedBy, interrupted, state }: any) => [state, endedBy, interrupted]),
    [
      ["stopped", "exit", undefined],
      ["blocked", undefined, undefined],
      ["stopped", "exit", undefined],
    ],
  );
  assert.deepEqual([first.received, second.received, second.running], [["C-d", "C-d"], [], true]);
  assert.equal(
    report.sessions[1].reason,
    "Still busy after 10 minutes: The session is busy. It keeps running. " +
      "Use --now to stop it without waiting",
  );
  assert.deepEqual(codes(report), ["session-blocked"]);
  const took = clock.now() - began;
  assert.ok(took >= 600000 && took < 605000, `took ${took} ms`);
});

test("a stop says that it waits for the answer to a question", async (t) => {
  const { began, clock, ports, run, state } = await running(t);
  state.store = { pendingQuestions: [{ address: "ada", session: "ada" }] };
  clock.at(began + 20000, () => (state.store = {}));
  const notices: string[] = [];
  ports.notice = (line) => notices.push(line);
  assert.equal((await run(stop, "--name", "ada")).code, 0);
  assert.deepEqual(notices, ["waiting for ada (claude): The session has a pending question"]);
});

test("stop --now interrupts a turn at once", async (t) => {
  const { began, clock, frontend, run } = await running(t);
  frontend("ada").busy = true;
  const { report } = await run(stop, "--name", "ada", "--now");
  assert.deepEqual([report.sessions[0].endedBy, report.sessions[0].interrupted], ["exit", true]);
  assert.ok(frontend("ada").received.includes("C-c"));
  assert.ok(clock.now() - began < 3000);
});

test("the status of a turn and of a command of the user is seen, and text about one is not", () => {
  for (const [harness, text] of [
    ["codex", "• Working (1m 02s • esc to interrupt) · 1 background terminal"],
    ["codex", "◦ Working (4s • esc to interrupt)"],
    ["vibe", " ⠸ Generating… (3s Esc to interrupt)"],
    ["vibe", "⠋⠁ Running command… (4s Esc/Ctrl+C to interrupt)     ⌕"],
    ["vibe", "⠰⠄ Running command…\n(4s Ctrl+C to interrupt)"],
    ["vibe", "⠋⠁ Generating… (4s Esc again to interrupt)"],
    [
      "grok",
      "⠸ Waiting for response… 2.0s\n ❯\n  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts\n\n",
    ],
    ["pi", "── ⠸ Working ─────"],
    ["pi", " $ ./slow.sh\n\n ⠋ Running... (escape to cancel)"],
  ] as const) {
    assert.ok(showsTurn(harness, text), text);
  }
  for (const [harness, text] of [
    ["codex", "• Press esc to interrupt it\n  while it shows (esc to interrupt)"],
    ["vibe", "Press Ctrl+C again to quit"],
    ["vibe", "ctrl+c to quit · Ctrl+C to interrupt a command"],
    ["vibe", "Printed text: (4s Esc/Ctrl+C to interrupt) just before the end"],
    ["vibe", "⏷ Ran printf (4s Esc/Ctrl+C to interrupt)\n└ Text: (4s Esc/Ctrl+C to interrupt)"],
    ["vibe", "The footer\n(4s Esc/Ctrl+C to interrupt) means that it works"],
    ["grok", "The footer shows Ctrl+c:cancel\n  Shift+Tab:mode  │  Ctrl+x:shortcuts"],
    ["pi", "Running... (escape to cancel)"],
  ] as const) {
    assert.ok(!showsTurn(harness, text), text);
  }
});

test("a draft, a dialog and a question keep a session running, unless --now ends it", async (t) => {
  for (const [name, prepare, reason, draftLost] of [
    ["ada", ({ frontend }) => (frontend("ada").draft = "SECRET"), /holds a draft/, true],
    [
      "ada",
      ({ frontend }) => (frontend("ada").dialog = "❯ 1. Yes\n  2. No"),
      /unrecognized prompt/,
    ],
    ["ada", ({ frontend }) => (frontend("ada").job = true), /runs a background job/],
    [
      "ada-3",
      ({ state }) => (state.store = { pendingQuestions: [{ address: "ada", session: "ada-3" }] }),
      /pending question/,
    ],
    [
      "ada",
      ({ state }) => (state.store = { status: "unavailable", reason: "locked" }),
      /pending question is unknown: locked/,
    ],
    [
      "ada-3",
      ({ ports }) =>
        (ports.codexThreadGroup = async () => ({ directory: "/elsewhere", idle: false })),
      /not report the conversation as idle/,
    ],
    // Without a pane, whether a turn runs is unknown.
    ["ada", ({ frontend }) => (frontend("ada").pane.frontends = []), /no known pane/],
  ] as [string, (world: Awaited<ReturnType<typeof running>>) => unknown, RegExp, true?][]) {
    // eslint-disable-next-line no-await-in-loop
    const world = await running(t);
    prepare(world);
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await world.run(stop, "--name", name);
    assert.equal(code, 1);
    assert.match(report.problems[0].message, reason);
    assert.match(report.problems[0].message, /keeps running.*--now/);
    assert.ok(world.frontend(name).running);
    assert.deepEqual([world.frontend(name).received, world.signals], [[], []]);
    // eslint-disable-next-line no-await-in-loop
    const now = await world.run(stop, "--name", name, "--now");
    assert.equal(now.code, 0, JSON.stringify(now.report.problems));
    assert.equal(now.report.sessions[0].draftLost, draftLost);
    assert.doesNotMatch(JSON.stringify([report, now.report]), /SECRET/);
  }
});

test("a turn that begins while a session exits is not interrupted", async (t) => {
  const { began, clock, frontend, run, signals } = await running(t);
  const found = frontend("ada");
  found.ignored.add("C-d");
  clock.at(began + 1000, () => (found.busy = true));
  clock.at(began + 60000, () => {
    found.busy = false;
    found.ignored.clear();
  });
  const { code, report } = await run(stop, "--name", "ada");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(
    [report.sessions[0].endedBy, report.sessions[0].interrupted],
    ["exit", undefined],
  );
  assert.ok(!found.received.includes("C-c"));
  assert.deepEqual(signals, []);
  assert.ok(clock.now() - began >= 60000);
});

test("a frontend that does not exit gets SIGTERM and then SIGKILL, for all sessions at once", async (t) => {
  const { began, clock, frontend, run, signals } = await running(t);
  const keys = ["C-c", "C-d"];
  const ignore = (found: Frontend, ...inputs: string[]) =>
    inputs.forEach((input) => found.ignored.add(input));
  ignore(frontend("ada"), ...keys);
  ignore(frontend("ada-2"), ...keys, "SIGTERM");
  ignore(frontend("ada-3"), ...keys, "SIGTERM", "SIGKILL");
  for (const name of ["ada", "ada-2", "ada-3"]) {
    frontend(name).busy = true;
  }
  const pids = ["ada", "ada-2", "ada-3"].map((name) => frontend(name).process.pid);
  const { code, report } = await run(stop, "ada", "--now");
  assert.equal(code, 1);
  assert.deepEqual(
    report.sessions.map(({ endedBy, state }: any) => [state, endedBy]),
    [
      ["stopped", "sigterm"],
      ["stopped", "sigkill"],
      ["blocked", undefined],
    ],
  );
  assert.match(report.problems[0].message, /did not end after SIGKILL/);
  assert.deepEqual(signals, [
    ...pids.map((pid) => [pid, "SIGTERM"]),
    ...pids.slice(1).map((pid) => [pid, "SIGKILL"]),
  ]);
  assert.ok(clock.now() - began <= 90000, `took ${clock.now() - began} ms`);
});

test("a signal goes only to the process that was verified", async (t) => {
  const { clock, frontend, run, signals } = await running(t);
  // Another process has the PID when the frontend is gone.
  const [reused, changed] = [frontend("ada"), frontend("ada-2")];
  [reused, changed].forEach(({ ignored }) => ["C-c", "C-d"].forEach((key) => ignored.add(key)));
  clock.at(clock.now() + 5000, () => {
    reused.process.startTime = "9999";
    changed.process.conversation = id(9);
  });
  const { code, report } = await run(stop, "--harness", "claude");
  assert.equal(code, 1);
  assert.equal(report.sessions[0].state, "stopped");
  assert.equal(report.sessions[1].state, "blocked");
  assert.match(report.sessions[1].reason, /could not be verified again before SIGTERM/);
  assert.deepEqual(signals, []);
});

test("a process that ends just before its signal is stopped", async (t) => {
  const { frontend, ports, run } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
  assert.equal((await run(start, "--harness", "pi")).code, 0);
  ports.signal = () => {
    frontend("ada").exit();
    throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
  };
  const { code, report } = await run(stop, "ada");
  assert.deepEqual([code, report.sessions[0].state], [0, "stopped"]);
});

test("stopping a Codex session interrupts the turn that its app server still runs", async (t) => {
  const { ports, run } = await running(t);
  const calls: string[][] = [];
  ports.codexInterrupt = async (...args) => {
    calls.push(args);
    return true;
  };
  const { code, report } = await run(stop, "--name", "ada-3", "--now");
  assert.equal(code, 0);
  assert.deepEqual(calls, [[SOCKET, id(3)]]);
  assert.deepEqual(report.sessions[0], {
    name: "ada-3",
    address: "ada",
    harness: "codex",
    state: "stopped",
    endedBy: "exit",
    interrupted: true,
    paneClosed: true,
  });
  assert.equal((await run(start, "--harness", "codex")).code, 0);
  ports.codexInterrupt = async () => {
    throw new Error("no answer");
  };
  const failed = await run(stop, "--name", "ada-3", "--now");
  assert.equal(failed.code, 1);
  assert.equal(failed.report.sessions[0].state, "stopped");
  assert.deepEqual(codes(failed.report), ["codex-turn-not-interrupted"]);
});

test("the process alone identifies a session to stop, whatever its pane shows", async (t) => {
  const { frontend, run, signals, tmuxCalls } = await running(t);
  const [first, second, codex] = [frontend("ada"), frontend("ada-2"), frontend("ada-3")];
  // The frontend asks a question before it opens the conversation.
  codex.process.threadTitleConfigured = true;
  codex.pane.title = "codex";
  codex.dialog = "Folder access\nTrust this folder?\n› 1. Trust and continue";
  Object.assign(codex.pane, { window: "other", name: "other" });
  first.process.cwd = "/elsewhere";
  second.pane.frontends = [];
  const { code, report } = await run(stop, "ada", "--now");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(
    report.sessions.map(({ endedBy }: any) => endedBy),
    // No pane is known for the second one, so it gets no keys.
    ["exit", "sigterm", "exit"],
  );
  assert.deepEqual(second.received, ["SIGTERM"]);
  assert.ok(!tmuxCalls.flat().includes("undefined"));
  assert.deepEqual(signals, [[second.process.pid, "SIGTERM"]]);
});

test("a session with several or unreadable processes gets no key or signal", async (t) => {
  for (const change of [
    (process: ProcessInfo, all: ProcessInfo[]) => {
      all.push({ ...process, pid: 999 });
    },
    (process: ProcessInfo) => {
      process.unreadable = "working directory";
    },
    (process: ProcessInfo) => {
      process.unreadable = "command line";
      delete process.conversation;
    },
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const { frontend, ports, run, signals } = await running(t);
    const { processes } = ports;
    const extra: ProcessInfo[] = [];
    change(frontend("ada").process, extra);
    ports.processes = () => [...processes!(), ...extra];
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(stop, "--name", "ada");
    assert.equal(code, 1);
    assert.deepEqual(codes(report), ["session-blocked"]);
    assert.deepEqual([frontend("ada").received, signals], [[], []]);
  }
});

test("a session that never reached its working directory stops too", async (t) => {
  const { frontend, root, run } = await running(t);
  frontend("ada").process.cwd = root;
  const { code, report } = await run(stop, "--name", "ada");
  assert.equal(code, 0);
  assert.equal(report.sessions[0].endedBy, "exit");
});

test("stop waits for Pi's turn and ends Pi with a signal, not with keys", async (t) => {
  const { clock, frontend, run, signals } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
  assert.equal((await run(start, "--harness", "pi")).code, 0);
  frontend("ada").busy = true;
  const began = clock.now();
  clock.at(began + 5000, () => (frontend("ada").busy = false));
  const { code, report } = await run(stop, "--name", "ada");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.ok(clock.now() - began >= 5000);
  assert.equal(report.sessions[0].endedBy, "sigterm");
  assert.deepEqual([frontend("ada").received, signals.length], [["SIGTERM"], 1]);
});

for (const harness of ["codex", "pi"]) {
  test(`a draft in the editor of ${harness} keeps the session, and --now reports that it was lost`, async (t) => {
    const { frontend, run, signals } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
    assert.equal((await run(start, "--harness", harness)).code, 0);
    for (const verb of [stop, restart]) {
      frontend("ada").draft = "SECRET";
      // eslint-disable-next-line no-await-in-loop
      const kept = await run(verb, "ada");
      assert.equal(kept.code, 1);
      assert.match(kept.report.problems[0].message, /holds a draft.*keeps running.*--now/);
      assert.deepEqual([frontend("ada").running, signals.length], [true, 0]);
      assert.doesNotMatch(JSON.stringify(kept.report), /SECRET/);
    }
    for (const verb of [restart, stop]) {
      frontend("ada").draft = "SECRET";
      // eslint-disable-next-line no-await-in-loop
      const { code, report } = await run(verb, "ada", "--now");
      assert.deepEqual([code, report.sessions[0].draftLost], [0, true]);
    }
  });
}

for (const harness of ["codex", "pi"]) {
  test(`a draft that begins between the look at ${harness} and its end keeps the session`, async (t) => {
    const { clock, frontend, ports, run, signals } = workspace(t, (dir) => [
      role("ada", { cwd: dir }),
    ]);
    assert.equal((await run(start, "--harness", harness)).code, 0);
    const { tmux } = ports;
    let reads = 0;
    ports.tmux = (args) => {
      // The first two readings are those of the wait, the second under the lock.
      if (args.includes("capture-pane") && ++reads === 3) {
        frontend("ada").draft = "SECRET";
        clock.at(clock.now() + 5000, () => (frontend("ada").draft = ""));
      }
      return tmux!(args);
    };
    const began = clock.now();
    const { code, report } = await run(stop, "ada");
    assert.deepEqual(
      [code, report.sessions[0].draftLost, signals.length],
      [0, undefined, harness === "pi" ? 1 : 0],
    );
    assert.ok(clock.now() - began >= 5000);
  });
}

for (const harness of ["pi", "vibe"]) {
  test(`stop waits while the pane of ${harness} is in copy mode`, async (t) => {
    const { clock, ports, run } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
    assert.equal((await run(start, "--harness", harness)).code, 0);
    const { tmux } = ports;
    let mode = "1";
    ports.tmux = (args) =>
      args.some((arg) => arg.startsWith("#{pane_in_mode}"))
        ? tmux!(args).replace(/^0/, mode)
        : tmux!(args);
    const notices: string[] = [];
    ports.notice = (line) => notices.push(line);
    const began = clock.now();
    clock.at(began + 20000, () => (mode = "0"));
    assert.equal((await run(stop, "--name", "ada")).code, 0);
    assert.ok(clock.now() - began >= 20000);
    assert.deepEqual(notices, [`waiting for ada (${harness}): The pane is in copy mode`]);
  });
}

test("a verified session whose conversation quotes a dialog stops without waiting", async (t) => {
  const { clock, frontend, run } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
  assert.equal((await run(start, "--harness", "vibe")).code, 0);
  frontend("ada").said = "Do you trust the contents of this directory?";
  const began = clock.now();
  const { code, report } = await run(stop, "ada");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.ok(clock.now() - began < 10_000);
});

test("only a detached command waits for the lock for as long as another one can hold it", (t) => {
  const { ports } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
  assert.ok(actWaitSeconds(ports) < 600);
  const env = { ...ports.env, COORDINATION_KIT_DETACHED: "1" };
  assert.ok(actWaitSeconds({ ...ports, env }) >= 3600);
});

test("stop --all pauses wakes, then stops the sessions and then the runner", async (t) => {
  const { frontends, ports, root, run, state } = await running(t, { delivery: { managed: true } });
  const receipt = { pid: null, problems: [], stopped: true };
  const calls: string[][] = [];
  ports.dk = (args, env = {}) => {
    calls.push(args);
    assert.ok(frontends.every((found) => !found.running));
    assert.equal(env.CODEX_THREAD_ID, undefined);
    return { status: 0, stdout: JSON.stringify({ schema: 2, ...receipt }) };
  };
  ports.env = { ...ports.env, CODEX_THREAD_ID: id(9) };
  const { code, report } = await run(stop, "--all");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.equal(state.paused, true);
  assert.deepEqual(report.wakes, { paused: true });
  assert.deepEqual(report.runner, { action: "already-stopped" });
  assert.deepEqual(calls, [["runner", "stop", "--workspace", root]]);
  receipt.stopped = false;
  const unverified = await run(stop, "--all");
  assert.equal(unverified.code, 1);
  assert.deepEqual(codes(unverified.report), ["runner-blocked"]);
  assert.match(unverified.report.runner.reason, /printed an unexpected report/);
});

test("stop --all ends no session before all are idle", async (t) => {
  const { began, clock, frontend, frontends, run } = await running(t);
  frontend("ada-2").busy = true;
  let atTen: boolean[] = [];
  clock.at(began + 10000, () => (atTen = frontends.map((found) => found.running)));
  clock.at(began + 20000, () => (frontend("ada-2").busy = false));
  assert.equal((await run(stop, "--all")).code, 0);
  assert.ok(atTen.length > 0 && atTen.every(Boolean));
  assert.ok(frontends.every((found) => !found.running));
});

test("stop --all changes nothing when a session stays busy", async (t) => {
  const { frontend, frontends, ports, run, state } = await running(t, {
    delivery: { managed: true },
  });
  frontend("ada-2").busy = true;
  ports.dk = () => assert.fail("the runner goes on");
  const notices: string[] = [];
  ports.notice = (line) => notices.push(line);
  const { code, report } = await run(stop, "--all");
  assert.equal(code, 1);
  assert.ok(frontends.every((found) => found.running && found.received.length === 0));
  assert.deepEqual([state.paused, report.wakes, report.runner], [false, { paused: false }, null]);
  assert.deepEqual(notices, ["waiting for ada (claude): The session is busy"]);
  const other = "Another session stayed busy";
  assert.deepEqual(
    report.sessions.map(({ reason }: any) => reason),
    [
      other,
      "Still busy after 10 minutes: The session is busy. It keeps running. " +
        "Use --now to stop it without waiting",
      other,
    ],
  );
  state.paused = true;
  await run(stop, "--all");
  assert.equal(state.paused, true, "an earlier pause stays");
});

test("stop changes nothing when the wake pause fails", async (t) => {
  const { frontends, ports, run } = await running(t);
  ports.coordination.setWakesPaused = async () => {
    throw new Error("wake lock busy");
  };
  await assert.rejects(run(stop, "--all"), /wake lock busy/);
  assert.ok(frontends.every((found) => found.running));
});

test("the caller's own session is stopped last, by a process of its own", async (t) => {
  for (const [harness, args, own] of [
    ["claude", ["--all", "--now"], "session stop ada --harness claude --now"],
    ["codex", ["ada"], "session stop ada --harness codex"],
  ] as [string, string[], string][]) {
    // eslint-disable-next-line no-await-in-loop
    const { frontend, frontends, ports, root, run, state, tmuxCalls } = await running(t);
    const output = join(root, ".coordination-kit/launch/detached-output.log");
    if (harness === "claude") {
      ports.pid = frontend("ada").process.pid!;
    } else {
      ports.env = { ...ports.env, CODEX_THREAD_ID: id(3) };
    }
    rmSync(join(root, "node_modules"), { recursive: true });
    // eslint-disable-next-line no-await-in-loop
    const refused = await run(stop, ...args).catch((error: unknown) => error);
    assert.match(String(refused), /Not scheduled: the CLI that would run is missing/);
    assert.equal(tmuxCalls.filter(([name]) => name === "run-shell").length, 0);
    assert.ok(frontends.every(({ running: runs }) => runs) && !state.paused);
    installKit(root);
    const { tmux } = ports;
    let left: string[] = [];
    ports.tmux = (call) => {
      if (call[0] === "run-shell") {
        left = frontends.filter(({ running: runs }) => runs).map(({ pane }) => pane.name!);
      }
      return tmux!(call);
    };
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(stop, ...args);
    assert.equal(code, 0);
    const mine = harness === "claude" ? "ada" : "ada-3";
    assert.deepEqual(left, [mine]);
    for (const session of report.sessions) {
      assert.equal(session.state, session.name === mine ? "scheduled" : "stopped");
    }
    assert.deepEqual(frontend(mine).received, []);
    assert.equal(report.detachedOutput, output);
    assert.equal(statSync(output).mode & 0o777, 0o600);
    const [scheduled] = tmuxCalls.filter(([name]) => name === "run-shell");
    assert.match(scheduled![2]!, /^env .* -u CODEX_THREAD_ID .* COORDINATION_KIT_DETACHED=1 /);
    assert.ok(scheduled![2]!.endsWith(`${own} >${output} 2>&1`), scheduled![2]);
  }
});

test("a blocked session that stops itself is still recognised", async (t) => {
  const { frontend, frontends, ports, run } = await running(t);
  const { process } = frontend("ada");
  process.cwd = "/elsewhere";
  ports.pid = process.pid!;
  const { report } = await run(stop, "--name", "ada");
  assert.equal(report.sessions[0].state, "scheduled");
  assert.ok(frontends.every(({ received }) => !received.length));
});

test("a stopped Codex session is asked for its turn again, unless no app server runs", async (t) => {
  const { frontend, ports, run } = await running(t);
  frontend("ada-3").exit();
  const already = { name: "ada-3", address: "ada", harness: "codex", state: "stopped" };
  const outcome = async (interrupt: () => Promise<boolean>) => {
    ports.codexInterrupt = interrupt;
    const { report } = await run(stop, "--name", "ada-3", "--now");
    return [report.sessions[0], codes(report)];
  };
  const kept = { ...already, action: "already-stopped" };
  assert.deepEqual(await outcome(async () => true), [
    { ...kept, interrupted: true, paneClosed: true },
    [],
  ]);
  assert.deepEqual(await outcome(async () => false), [kept, []]);
  const unreachable = async () => {
    throw new CodexUnreachable("proxy exited");
  };
  assert.deepEqual(await outcome(unreachable), [kept, []]);
  const failing = async () => {
    throw new Error("no answer");
  };
  assert.deepEqual((await outcome(failing))[1], ["codex-turn-not-interrupted"]);
});

test("stop reads the sessions again under the lock", async (t) => {
  const { frontend, ports, run, state } = await running(t);
  const { sessionList } = ports.coordination;
  let reads = 0;
  ports.coordination.sessionList = () => {
    if (++reads === 2) {
      // A Codex reset held the lock.
      const member = state.roles[0]!.sessions[2]!;
      member.codexResetFrom.push(member.conversation);
      member.conversation = id(33);
      frontend("ada-3").pane.title = `host | ${id(33).slice(0, 29)}...`;
    }
    return sessionList();
  };
  const interrupted: string[] = [];
  ports.codexInterrupt = async (_socket, conversation) => {
    interrupted.push(conversation);
    return true;
  };
  const { report } = await run(stop, "--name", "ada-3", "--now");
  assert.equal(report.sessions[0].state, "stopped", JSON.stringify(report));
  assert.deepEqual(interrupted, [id(33)]);
});

test("exit keys never reach a session that runs another one as its child", async (t) => {
  const { frontend, run, signals } = await running(t);
  const [host, child] = [frontend("ada"), frontend("ada-2")];
  child.pane.dead = true;
  child.pane.frontends = [];
  host.pane.frontends.push(child.process);
  const { report } = await run(stop, "--name", "ada-2", "--now");
  assert.equal(report.sessions[0].endedBy, "sigterm");
  assert.deepEqual(host.received, []);
  assert.deepEqual(signals, [[child.process.pid, "SIGTERM"]]);
});

test("a stop of a Codex session records it as stopped, and a start as started", async (t) => {
  const { root, run } = await running(t);
  const act = () => lastAct(join(root, ".coordination-kit/launch"), { conversation: id(3) })?.act;
  assert.equal(act(), "started");
  await run(stop, "ada", "--harness", "codex");
  assert.equal(act(), "stopped");
  await run(start, "ada", "--harness", "codex");
  assert.equal(act(), "started");
});

test("a stop closes the pane that a session leaves, also after a crash, and a restart keeps it", async (t) => {
  const { frontend, launches, run } = await running(t);
  frontend("ada").exit();
  const { report } = await run(stop, "ada", "--harness", "claude");
  assert.deepEqual(
    report.sessions.map(({ action, paneClosed }: any) => [action, paneClosed]),
    [
      ["already-stopped", true],
      [undefined, true],
    ],
  );
  assert.deepEqual([frontend("ada").closed, frontend("ada-2").closed], [true, true]);
  await run(restart, "ada", "--harness", "codex");
  assert.equal(frontend("ada-3").closed, false);
  assert.equal(launches().at(-1)![0], "respawn-pane");
});

test("a stop leaves the pane of a user's own shell, and waits for a pane that still ends", async (t) => {
  const { clock, frontend, run } = await running(t);
  const [first, second] = [frontend("ada"), frontend("ada-2")];
  // The shell of the user goes on where they started the session by hand.
  first.exit = () => {
    first.running = false;
    Object.assign(first.pane, { frontends: [], shell: true });
  };
  second.exit = () => {
    second.running = false;
    second.pane.frontends = [];
    clock.at(clock.now() + 500, () => (second.pane.dead = true));
  };
  await run(stop, "ada", "--harness", "claude");
  assert.deepEqual([first.closed, second.closed], [false, true]);
});
