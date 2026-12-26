import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import { CodexUnreachable } from "../codex/threadName.ts";
import { runStart } from "./start.ts";
import { runStop } from "./stop.ts";
import { command } from "../testing/command.ts";
import { crew } from "../testing/coordinationKit.ts";
import { installKit } from "../testing/installedKit.ts";
import { codes, type Frontend, id, SOCKET, workspace } from "../testing/workspace.ts";
import type { ProcessInfo } from "../types.ts";

const start = command(runStart, "start");
const stop = command(runStop, "stop");

/** Two Claude sessions and one Codex session that run in one working directory. */
async function running(t: TestContext, settings: Record<string, unknown> = {}) {
  const world = workspace(
    t,
    (dir) => [
      crew(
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
  const members = structuredClone(state.crews[0]!.sessions);
  const { code, report } = await run(stop, "--session", "ada-2");
  assert.equal(code, 0);
  assert.deepEqual(report, {
    schema: 5,
    ok: true,
    sessions: [
      { name: "ada-2", crew: "ada", harness: "claude", state: "stopped", endedBy: "exit" },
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
  assert.deepEqual(state.crews[0]!.sessions, members, "the membership stays");
  assert.equal(
    (await run(stop, "--session", "ada-2")).report.sessions[0].action,
    "already-stopped",
  );
  assert.equal((await run(start, "--harness", "claude")).code, 0);
  assert.equal(launches().length, 1);
  assert.match(launches()[0]!.at(-1)!, new RegExp(`'--resume' '${id(2)}'`));
});

test("stop waits for a running turn to end, and interrupts one that takes too long", async (t) => {
  for (const [settings, args, endsAfter, waits, interrupted] of [
    [{}, [], 20000, 20000, undefined],
    [{}, [], null, 60000, true],
    [{ stopTimeoutSeconds: 5 }, [], null, 5000, true],
    [{}, ["--now"], null, 0, true],
  ] as [Record<string, unknown>, string[], number | null, number, true | undefined][]) {
    // eslint-disable-next-line no-await-in-loop
    const { began, clock, frontend, run } = await running(t, settings);
    const busy = frontend("ada");
    busy.busy = true;
    if (endsAfter !== null) {
      clock.at(began + endsAfter, () => (busy.busy = false));
    }
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(stop, "--session", "ada", ...args);
    assert.equal(code, 0);
    assert.equal(report.sessions[0].endedBy, "exit");
    assert.equal(report.sessions[0].interrupted, interrupted);
    assert.equal(busy.received.includes("C-c"), interrupted === true);
    const took = clock.now() - began;
    assert.ok(took >= waits && took < waits + 3000, `took ${took} ms`);
  }
});

test("drafts, dialogs and pending questions do not delay a stop, and a lost draft is not quoted", async (t) => {
  const { began, clock, frontend, run, state } = await running(t);
  frontend("ada").draft = "SECRET";
  frontend("ada-2").dialog = "❯ 1. Yes\n  2. No";
  state.questions = [{ id: "q-1", crew: "ada", session: "ada", state: "pending" }];
  const { code, report } = await run(stop, "--harness", "claude");
  assert.equal(code, 0);
  assert.deepEqual(
    report.sessions.map(({ draftLost, endedBy }: any) => [endedBy, draftLost]),
    [
      ["exit", true],
      ["exit", undefined],
    ],
  );
  assert.doesNotMatch(JSON.stringify(report), /SECRET/);
  assert.ok(clock.now() - began < 3000);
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
  const { code, report } = await run(stop, "ada");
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

test("stopping a Codex session interrupts the turn that its app server still runs", async (t) => {
  const { ports, run } = await running(t);
  const calls: string[][] = [];
  ports.codexInterrupt = async (...args) => {
    calls.push(args);
    return true;
  };
  const { code, report } = await run(stop, "--session", "ada-3");
  assert.equal(code, 0);
  assert.deepEqual(calls, [[SOCKET, id(3)]]);
  assert.deepEqual(report.sessions[0], {
    name: "ada-3",
    crew: "ada",
    harness: "codex",
    state: "stopped",
    endedBy: "exit",
    interrupted: true,
  });
  assert.equal((await run(start, "--harness", "codex")).code, 0);
  ports.codexInterrupt = async () => {
    throw new Error("no answer");
  };
  const failed = await run(stop, "--session", "ada-3");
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
  const { code, report } = await run(stop, "ada");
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
    const { code, report } = await run(stop, "--session", "ada");
    assert.equal(code, 1);
    assert.deepEqual(codes(report), ["session-blocked"]);
    assert.deepEqual([frontend("ada").received, signals], [[], []]);
  }
});

test("a session that never reached its working directory stops too", async (t) => {
  const { frontend, root, run, state } = await running(t);
  state.crews[0]!.claudeLaunchCwd = root;
  frontend("ada").process.cwd = root;
  const { code, report } = await run(stop, "--session", "ada");
  assert.equal(code, 0);
  assert.equal(report.sessions[0].endedBy, "exit");
});

test("stop finds a Vibe session by the evidence of its hook, after a reset too", async (t) => {
  const { frontend, run, state } = workspace(t, (dir) => [crew("ada", { cwd: dir })]);
  assert.equal((await run(start, "--harness", "vibe")).code, 0);
  const [member] = state.crews[0]!.sessions;
  member!.conversation = id(5);
  assert.equal(
    (await run(stop, "--session", "ada")).code,
    1,
    "no evidence of the new conversation",
  );
  member!.frontend = { ...(member!.frontend as object), conversation: id(5) };
  const { code, report } = await run(stop, "--session", "ada");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.equal(frontend("ada").running, false);
});

test("stop waits for Pi's turn and ends Pi with a signal, not with keys", async (t) => {
  const { clock, frontend, run, signals } = workspace(t, (dir) => [crew("ada", { cwd: dir })]);
  assert.equal((await run(start, "--harness", "pi")).code, 0);
  frontend("ada").dialog = "── ⠸ Working ─────";
  const began = clock.now();
  clock.at(began + 5000, () => (frontend("ada").dialog = null));
  const { code, report } = await run(stop, "--session", "ada");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.ok(clock.now() - began >= 5000);
  assert.equal(report.sessions[0].endedBy, "sigterm");
  assert.deepEqual([frontend("ada").received, signals.length], [["SIGTERM"], 1]);
});

test("stop --all pauses wakes, then stops the sessions and then the runner", async (t) => {
  const { frontends, ports, root, run, state } = await running(t, { delivery: { managed: true } });
  const receipt = { method: "none", pid: null, problems: [], stopped: true, warnings: [] };
  const calls: string[][] = [];
  ports.dk = (args, env = {}) => {
    calls.push(args);
    assert.ok(frontends.every((found) => !found.running));
    assert.equal(env.CODEX_THREAD_ID, undefined);
    return { status: 0, stdout: JSON.stringify({ schema: 1, ...receipt }) };
  };
  ports.env = { ...ports.env, CODEX_THREAD_ID: id(9) };
  const { code, report } = await run(stop, "--all");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.equal(state.paused, true);
  assert.deepEqual(report.wakes, { paused: true });
  assert.deepEqual(report.runner, { action: "already-stopped" });
  assert.deepEqual(calls, [["runner", "stop", "--root", root]]);
  receipt.stopped = false;
  const unverified = await run(stop, "--all");
  assert.equal(unverified.code, 1);
  assert.deepEqual(codes(unverified.report), ["runner-blocked"]);
  assert.match(unverified.report.runner.reason, /no receipt of a stopped runner/);
});

test("stop changes nothing when the wake pause fails", async (t) => {
  const { frontends, ports, run } = await running(t);
  const { ck } = ports;
  ports.ck = (dir, args, env) =>
    args[0] === "wake" ? { status: 1, stderr: "wake lock busy" } : ck!(dir, args, env);
  await assert.rejects(run(stop, "--all"), /wake lock busy/);
  assert.ok(frontends.every((found) => found.running));
});

test("a stop that includes the caller's own session runs detached from its turn", async (t) => {
  for (const [harness, args, detached] of [
    ["claude", ["--all", "--now"], "'stop' '--all' '--now'"],
    ["codex", ["--harness", "codex"], "'stop' '--session' 'ada-3'"],
  ] as [string, string[], string][]) {
    // eslint-disable-next-line no-await-in-loop
    const { frontend, frontends, ports, root, run, tmuxCalls } = await running(t);
    const output = join(root, ".workspace-kit/detached-output.log");
    if (harness === "claude") {
      ports.pid = frontend("ada").process.pid!;
    } else {
      ports.env = { ...ports.env, CODEX_THREAD_ID: id(3) };
    }
    // eslint-disable-next-line no-await-in-loop
    const refused = await run(stop, ...args).catch((error: unknown) => error);
    assert.match(String(refused), /Not scheduled: .*missing: .*workspace-kit\/dist\/cli\.js$/);
    assert.equal(tmuxCalls.filter(([name]) => name === "run-shell").length, 0);
    installKit(root, "workspace-kit");
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(stop, ...args);
    assert.equal(code, 0);
    assert.ok(report.sessions.every(({ state }: any) => state === "scheduled"));
    assert.equal(report.detachedOutput, output);
    assert.equal(statSync(output).mode & 0o777, 0o600);
    assert.ok(frontends.every((found) => found.running && !found.received.length));
    const [scheduled] = tmuxCalls.filter(([name]) => name === "run-shell");
    assert.match(scheduled![2]!, /^'env' .*'-u' 'CODEX_THREAD_ID' .*'WORKSPACE_KIT_DETACHED=1' /);
    assert.ok(scheduled![2]!.endsWith(`${detached} >'${output}' 2>&1`), scheduled![2]);
  }
});

test("a blocked session that stops itself is still recognised", async (t) => {
  const { frontend, frontends, ports, root, run } = await running(t);
  const { process } = frontend("ada");
  process.cwd = "/elsewhere";
  ports.pid = process.pid!;
  installKit(root, "workspace-kit");
  const { report } = await run(stop, "--session", "ada");
  assert.equal(report.sessions[0].state, "scheduled");
  assert.ok(frontends.every(({ received }) => !received.length));
});

test("a stopped Codex session is asked for its turn again, unless no app server runs", async (t) => {
  const { frontend, ports, run } = await running(t);
  frontend("ada-3").exit();
  const already = { name: "ada-3", crew: "ada", harness: "codex", state: "stopped" };
  const outcome = async (interrupt: () => Promise<boolean>) => {
    ports.codexInterrupt = interrupt;
    const { report } = await run(stop, "--session", "ada-3");
    return [report.sessions[0], codes(report)];
  };
  const kept = { ...already, action: "already-stopped" };
  assert.deepEqual(await outcome(async () => true), [{ ...kept, interrupted: true }, []]);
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
  const { ck } = ports;
  let reads = 0;
  ports.ck = (root, args, env) => {
    if (args.join(" ") === "crew list" && ++reads === 2) {
      // A Codex reset held the lock.
      const member = state.crews[0]!.sessions[2]!;
      member.codexResetFrom.push(member.conversation);
      member.conversation = id(33);
      frontend("ada-3").pane.title = `host | ${id(33).slice(0, 29)}...`;
    }
    return ck!(root, args, env);
  };
  const interrupted: string[] = [];
  ports.codexInterrupt = async (_socket, conversation) => {
    interrupted.push(conversation);
    return true;
  };
  const { report } = await run(stop, "--session", "ada-3");
  assert.equal(report.sessions[0].state, "stopped", JSON.stringify(report));
  assert.deepEqual(interrupted, [id(33)]);
});

test("exit keys never reach a session that runs another one as its child", async (t) => {
  const { frontend, run, signals } = await running(t);
  const [host, child] = [frontend("ada"), frontend("ada-2")];
  child.pane.dead = true;
  child.pane.frontends = [];
  host.pane.frontends.push(child.process);
  const { report } = await run(stop, "--session", "ada-2");
  assert.equal(report.sessions[0].endedBy, "sigterm");
  assert.deepEqual(host.received, []);
  assert.deepEqual(signals, [[child.process.pid, "SIGTERM"]]);
});
