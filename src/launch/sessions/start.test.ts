import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { test } from "vitest";

import { lastAct } from "../../adapters/shared/kitAct.ts";
import { writeUserConfig } from "../../core/testFixtures.ts";
import { owedInstructions, oweInstructions } from "../instructions/owedInstructions.ts";
import { observeStatus } from "../status.ts";
import { command } from "../testing/command.ts";
import { callsOf, role } from "../testing/coordinationKit.ts";
import { runnerPorts, START_RECEIPT } from "../testing/deliveryKit.ts";
import { QUESTION_DIALOG } from "../testing/fakeClaude.ts";
import { writeSettings } from "../testing/settings.ts";
import {
  codes,
  Frontend,
  id,
  installVibe,
  shellWords,
  SOCKET,
  workspace,
} from "../testing/workspace.ts";
import type { Pane, Session } from "../types.ts";
import { blockedProblems } from "./lifecycleReport.ts";
import { marker } from "./plan.ts";
import { runRegroup } from "./regroup.ts";
import { runRestart } from "./restart.ts";
import { runStart } from "./start.ts";
import { runStop } from "./stop.ts";

const regroup = command(runRegroup);
const readStatus = command(observeStatus);
const restart = command(runRestart);
const start = command(runStart);
const stop = command(runStop);
const work = (report: any) =>
  report.sessions.map(({ action, name, state }: any) => [name, state, action]);
const CLAUDE = ["--harness", "claude"];
const CODEX = ["--harness", "codex"];

test("start creates the first session of each role, and repeating it changes nothing", async (t) => {
  for (const [harness, option] of [
    ["claude", "--session-id"],
    ["codex", "resume"],
    ["grok", "--session-id"],
    ["vibe", "--session-id"],
    ["pi", "--session-id"],
  ]) {
    const { ck, frontends, launches, root, run, sent, state } = workspace(t, (dir) => [
      role("ada/tech", { cwd: join(dir, "ada") }),
      role("ops", { cwd: dir }),
    ]);
    // eslint-disable-next-line no-await-in-loop
    const first = await run(start, "--harness", harness!);
    assert.equal(first.code, 0, JSON.stringify(first.report.problems));
    assert.deepEqual(work(first.report), [
      ["ada-tech", "live", "created"],
      ["ops", "live", "created"],
    ]);
    assert.deepEqual(
      first.report.sessions.map(({ tmuxSession }: any) => tmuxSession),
      [harness, harness],
    );
    const launched = frontends.map(({ pane, process }) => [pane.window, process.cwd]);
    assert.deepEqual(launched, [
      ["ada-tech", join(root, "ada")],
      ["ops", root],
    ]);
    for (const [index, { process }] of frontends.entries()) {
      const [member] = state.roles[index]!.sessions;
      if (harness !== "pi") {
        assert.equal(member!.conversation, process.conversation);
      }
      assert.equal(member!.harness, harness);
      assert.ok(launches()[index]!.at(-1)!.includes(` ${option} `));
    }
    assert.equal(sent.length, 2);
    const joins = callsOf(ck, "joinSession").length;
    // eslint-disable-next-line no-await-in-loop
    const again = await run(start, "--harness", harness!);
    assert.equal(again.code, 0);
    assert.deepEqual(work(again.report), [
      ["ada-tech", "live", "kept"],
      ["ops", "live", "kept"],
    ]);
    assert.deepEqual([launches().length, sent.length], [2, 2]);
    assert.equal(
      callsOf(ck, "joinSession").length,
      joins,
      "a running session does not start again",
    );
  }
});

test("start resumes the harness's session of a role and leaves other harnesses alone", async (t) => {
  const { frontend, frontends, launches, run, state } = workspace(t, (dir) => [
    role(
      "ada/tech",
      { cwd: join(dir, "ada") },
      { harness: "claude", conversation: id(1) },
      { harness: "codex", conversation: id(2) },
    ),
    role("ops", { cwd: dir }),
  ]);
  const { code, report } = await run(start, "ada/tech", ...CLAUDE);
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(work(report), [["ada-tech", "live", "started"]]);
  assert.ok(
    launches()[0]!
      .at(-1)!
      .includes(` --resume ${id(1)} `),
  );
  assert.deepEqual(state.roles[1]!.sessions, []);
  // A second harness joins the same role in the same working directory, beside the running
  // sessions.
  const codex = await run(start, "ada/tech", ...CODEX);
  assert.equal(codex.code, 0, JSON.stringify(codex.report.problems));
  assert.deepEqual(work(codex.report), [["ada-tech-2", "live", "started"]]);
  assert.equal(frontends.length, 2);
  assert.equal(new Set(frontends.map(({ process }) => process.cwd)).size, 1);
  // Only the session that ended starts again.
  frontend("ada-tech").exit();
  const again = await run(start, "ada/tech");
  assert.deepEqual(
    again.report.sessions.map(({ action }: any) => action),
    ["started", "kept"],
  );
});

test("a start with --lead makes its session the lead once it is live, and tells the role", async (t) => {
  const { ck, frontend, launches, ports, root, run, sent, state } = workspace(t, (dir) => [
    role("ada", { cwd: join(dir, "ada") }),
    role("ops", { cwd: dir }),
  ]);
  await run(start, ...CLAUDE);
  const leads = () => state.roles.map(({ sessions }) => sessions[0]!.name);
  const createThread = ports.codexThreadStart;
  ports.codexThreadStart = async () => {
    throw new Error("Codex is out");
  };
  const lead = () =>
    runStart(ports, {
      addresses: ["ada"],
      harness: "codex",
      lead: true,
      names: [],
      root,
      trust: [],
    });
  const failed = await lead();
  assert.deepEqual(codes(failed), ["session-not-created", "lead-not-changed"]);
  assert.deepEqual([failed.ok, failed.leads, leads()], [false, [], ["ada", "ops"]]);
  assert.deepEqual(callsOf(ck, "setLead"), []);

  Object.assign(ports, { codexThreadStart: createThread });
  const before = sent.length;
  const done = await lead();
  assert.ok(done.ok, JSON.stringify(done.problems));
  const change = { address: "ada", harness: "codex", lead: "ada-2" };
  assert.deepEqual(done.leads, [{ ...change, previous: "ada", previousHarness: "claude" }]);
  assert.deepEqual(leads(), ["ada-2", "ops"]);
  assert.ok(frontend("ada").running);
  // The new session's instructions, and then the change of the lead for both.
  assert.equal(sent.length, before + 3);

  const count = launches().length;
  assert.deepEqual((await lead()).leads, [
    { ...change, previous: "ada-2", previousHarness: "codex" },
  ]);
  assert.deepEqual([launches().length, sent.length], [count, before + 3]);
});

test("a session that cannot be created is a problem of its role only", async (t) => {
  const { frontends, ports, root, run, state } = workspace(t, (dir) => [
    role("ada/art", { cwd: join(dir, "ada") }),
    role("ada/tech", { cwd: join(dir, "ada") }),
  ]);
  let calls = 0;
  ports.codexThreadStart = async (socket, cwd, name) => {
    assert.deepEqual([socket, cwd], [SOCKET, root]);
    if (++calls === 1) {
      throw new Error(`Codex did not save ${name}`);
    }
    return id(7);
  };
  const { code, report } = await run(start, ...CODEX);
  assert.equal(code, 1);
  assert.deepEqual(report.problems, [
    {
      code: "session-not-created",
      message: "no codex session created: Codex did not save ada-art",
      subject: "ada/art",
    },
  ]);
  assert.deepEqual(state.roles[0]!.sessions, []);
  assert.deepEqual(
    frontends.map(({ process }) => process.conversation),
    [id(7)],
  );
});

test("a start or restart wakes each session for the messages that waited, unless paused", async (t) => {
  const { ck, run, sent, state } = workspace(t, (dir) => [
    role(
      "ada",
      { cwd: dir },
      { conversation: id(1) },
      { harness: "vibe", conversation: id(2) },
      { harness: "pi", conversation: id(3) },
    ),
  ]);
  const woken = () =>
    callsOf(ck, "wakeSession").map(([session, again]) => [(session as Session).name, again]);
  state.send = (message) => {
    sent.push(message);
    // The session has read the message already.
    return { state: "taken", wake: "none" };
  };
  assert.equal((await run(start)).code, 0);
  await run(stop, "ada");
  const before = woken().length;
  const { key } = sent.find(({ session }) => session === "ada")!;
  assert.equal((await run(start)).code, 0);
  assert.equal(sent.findLast(({ session }) => session === "ada")!.key, key, "the same message");
  assert.deepEqual(woken().slice(before), [
    ["ada", true],
    ["ada-2", true],
    ["ada-3", true],
  ]);
  await run(start);
  assert.deepEqual(woken().at(-1), ["ada-3", false], "one that was kept");
  const { length } = woken();
  await run(restart, "ada");
  assert.deepEqual(woken().slice(length), [
    ["ada", true],
    ["ada-2", true],
    ["ada-3", true],
  ]);

  // The message itself woke the session.
  state.send = () => ({ state: "unread", wake: "accepted" });
  await run(stop, "ada");
  await run(start);
  assert.deepEqual(woken().slice(-3), [
    ["ada", false],
    ["ada-2", false],
    ["ada-3", false],
  ]);

  ck.wakeSession = async () => {
    throw new Error("unreadable store");
  };
  await run(stop, "ada");
  assert.equal((await run(start)).code, 0);

  // The start goes on after a failed wake, so this counts the wakes instead of failing one.
  let wakes = 0;
  ck.wakeSession = async () => void (wakes += 1);
  state.paused = true;
  await run(stop, "ada");
  ck.setWakesPaused = async () => undefined;
  assert.equal((await run(start)).report.sessions[0].state, "live");
  assert.equal(wakes, 0);
});

test("a conversation that its harness lost gets the instructions whole when it begins again", async (t) => {
  const { run, sent, state } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
  ]);
  assert.equal((await run(start)).code, 0);
  await run(stop, "ada");
  assert.equal((await run(start)).code, 0);
  const [first, resumed] = sent;
  assert.equal(resumed!.key, first!.key);
  await run(stop, "ada");
  state.failures = { ada: "conversation-missing" };
  const { report } = await run(start);
  assert.deepEqual(work(report), [["ada", "live", "created"]]);
  const again = sent.at(-1)!;
  assert.notEqual(again.key, first!.key);
  assert.match(again.body, /These are your startup instructions/);
  state.failures = {};
  await run(start);
  assert.equal(sent.at(-1)!.key, again.key);
});

test("a session that Coordination Kit cannot vouch for is blocked, and the others start", async (t) => {
  const { ck, frontends, run, state } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { conversation: id(1) }, { conversation: id(2) }),
  ]);
  state.failures = { ada: "conversation-missing" };
  const { code, report } = await run(start, ...CODEX);
  assert.equal(code, 1);
  assert.deepEqual(
    report.sessions.map(({ name, state: found }: any) => [name, found]),
    [
      ["ada", "blocked"],
      ["ada-2", "live"],
    ],
  );
  assert.deepEqual(codes(report), ["session-blocked"]);
  assert.match(
    report.problems[0].message,
    /session remove ada --harness codex, then session start/,
  );
  assert.equal(frontends.length, 1);
  assert.equal(callsOf(ck, "sessionCheck").length, 1, "one session check for all");
});

test("a launch joins the role first, and tells the session its place, items and losses", async (t) => {
  const { ck, ports, root, run, sent, state } = workspace(t, (dir) => [
    role(
      "ada",
      { cwd: dir },
      { harness: "claude", conversation: id(1) },
      { harness: "claude", conversation: id(2) },
    ),
  ]);
  state.work = {
    ada: { items: ["ada:ada-0001"], lost: [] },
    "ada-2": { items: [], lost: [{ item: "ada:ada-0002", session: "ada" }] },
  };
  const order: string[] = [];
  const { tmux } = ports;
  const { joinSession } = ck;
  ck.joinSession = async (joining) => {
    order.push(`join ${joining.address} ${joining.conversation}`);
    return joinSession(joining);
  };
  ports.tmux = (args) => {
    if (["new-session", "new-window"].includes(args[0]!)) {
      order.push("launch");
    }
    return tmux!(args);
  };
  assert.equal((await run(start, ...CLAUDE)).code, 0);
  assert.deepEqual(order, [`join ada ${id(1)}`, "launch", `join ada ${id(2)}`, "launch"]);
  const [lead, second] = sent.map((args) => args.body);
  assert.deepEqual(
    sent.map((args) => args.session),
    ["ada", "ada-2"],
  );
  assert.match(lead!, /\nYou are the session ada \(claude\)\. .*\nYou lead the role: /);
  assert.match(lead!, /\nYour work items: ada:ada-0001\.\n/);
  assert.match(second!, /\nada \(claude\) leads the role, /);
  assert.match(
    second!,
    /\nYour work items: none\.\nTaken from you since your last start: ada:ada-0002 by ada \(claude\)\./,
  );
  assert.ok(second!.includes(`--workspace ${root} help`));
});

test("only a start of the whole workspace manages the runner, and each one resumes wakes", async (t) => {
  const { ports, root, run, state } = workspace(
    t,
    (dir) => [
      role("sample", { cwd: dir }, { conversation: id(1) }),
      role("other", { cwd: join(dir, "other") }, { conversation: id(2) }),
    ],
    { delivery: { managed: true, notify: ["sample"] } },
  );
  state.paused = true;
  const different = { code: "notify-different", message: "the running runner notifies nobody" };
  const native = runnerPorts([
    START_RECEIPT,
    { ...START_RECEIPT, started: false, warnings: [different] },
  ]);
  Object.assign(ports, { dk: native.dk, env: { ...ports.env, ...native.env } });
  const scoped = await run(start, "sample", ...CODEX);
  assert.equal(scoped.code, 0, JSON.stringify(scoped.report.problems));
  assert.equal(scoped.report.runner, null);
  assert.deepEqual(scoped.report.wakes, { paused: false, resumed: true });
  assert.equal(state.paused, false);
  const named = await run(start, "--name", "sample");
  assert.equal(named.code, 0, JSON.stringify(named.report.problems));
  assert.deepEqual([named.report.sessions.length, named.report.runner], [1, null]);
  assert.equal(native.calls.length, 0);
  state.paused = true;
  const whole = await run(start, ...CODEX);
  assert.equal(whole.code, 0, JSON.stringify(whole.report.problems));
  assert.deepEqual(whole.report.runner, { pid: 5151, action: "started" });
  assert.deepEqual(whole.report.wakes, { paused: false, resumed: true });
  assert.equal(state.paused, false);
  assert.deepEqual(native.calls[0]!.args, [
    ...["runner", "start", "--workspace", root, "--notify", "sample"],
  ]);
  const again = (await run(start, ...CODEX)).report;
  assert.deepEqual(again.runner, { pid: 5151, action: "kept" });
  assert.deepEqual(again.warnings, [{ ...different, subject: "runner" }]);
  for (const { env } of native.calls) {
    assert.deepEqual([env?.SSH_AUTH_SOCK, env?.CODEX_THREAD_ID], [undefined, undefined]);
  }
});

test("wakes stay paused when a session is blocked or ends during start", async (t) => {
  const { frontend, ports, run, state } = workspace(
    t,
    (dir) => [role("ada", { cwd: dir }, { conversation: id(1) })],
    { delivery: { managed: true } },
  );
  state.paused = true;
  ports.dk = () => {
    frontend("ada").exit();
    return { status: 0, stdout: JSON.stringify(START_RECEIPT) };
  };
  const { code, report } = await run(start, ...CODEX);
  assert.equal(code, 1);
  assert.deepEqual(codes(report), ["wakes-not-resumed"]);
  assert.match(report.problems[0].message, /\. Run session start again$/);
  assert.equal(state.paused, true);
  state.failures = { ada: "codex-socket-unavailable" };
  assert.deepEqual((await run(start, ...CODEX)).report.wakes, { paused: true, resumed: false });
});

test("a start resumes the conversation that a /clear in a stopped Vibe session started", async (t) => {
  const { launches, run, state } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { harness: "vibe", conversation: id(1) }),
  ]);
  const launched = () =>
    launches().map((argv) =>
      /VIBE_SESSION_ID=(\S+) vibe --resume (\S+)/u.exec(argv.at(-1)!)?.slice(1),
    );
  assert.equal((await run(start, "--harness", "vibe")).code, 0);
  state.clears = { ada: id(2) };
  // The running session keeps the ID that its commands have.
  assert.equal((await run(start, "--harness", "vibe")).code, 0);
  assert.deepEqual(launched(), [[id(1), id(1)]]);
  const { code, report } = await run(restart, "--harness", "vibe");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(launched().slice(1), [[id(2), id(2)]]);
});

const FAILED_VIBE = [
  " Failed to initialize: session/start failed: [invalid_params] Unknown model: no-such. Available:",
  "one, two",
].join("\n");

test("a Vibe that cannot open its conversation is blocked, and a start with another model opens it", async (t) => {
  const { clock, frontend, launches, onLaunch, run, sent, state } = workspace(t, (dir) => [
    role("ada", { cwd: dir }),
  ]);
  const vibe = ["ada", "--harness", "vibe"];
  onLaunch((launched) => {
    if (launches().length === 1) {
      launched.said = "⠋  Initializing…";
      clock.at(clock.now() + 2000, () => (launched.said = FAILED_VIBE));
    }
  });
  const reason =
    "Vibe did not start: session/start failed: [invalid_params] Unknown model: no-such. Available: one, two. " +
    "Correct that, for example with another --model, then run session start ada --harness vibe";
  const failed = await run(start, ...vibe);
  assert.equal(failed.code, 1);
  assert.deepEqual(
    [failed.report.sessions[0].state, failed.report.sessions[0].reason],
    ["blocked", reason],
  );
  assert.equal(sent.length, 0);
  const status = (await run(readStatus, "ada")).report.sessions[0];
  assert.deepEqual([status.state, status.reason], ["blocked", reason]);

  // Vibe saved nothing of the conversation.
  state.failures = { ada: "conversation-missing" };
  const withModel = (model: string) =>
    command((ports, asked) => runStart(ports, { ...asked, choice: { model } }));
  const again = await run(withModel("one"), ...vibe);
  assert.equal(again.code, 0, JSON.stringify(again.report.problems));
  assert.match(launches().at(-1)!.at(-1)!, / vibe --session-id \S+ .*--model one /);
  assert.equal(sent.length, 1);
  // It runs now, so it keeps its model.
  await assert.rejects(run(withModel("two"), ...vibe), /--model and --effort are for new sessions/);
  // A message that quotes the failure follows the prompt sign.
  frontend("ada").said = `> Failed to initialize: no\n${FAILED_VIBE}`;
  assert.equal((await run(readStatus, "ada")).report.sessions[0].state, "live");
});

test("a start after a rename of the folder copies the conversation of Pi, once", async (t) => {
  const { launches, root, run } = workspace(t, (cwd) => [
    role("ada", { cwd }, { harness: "pi", conversation: id(1) }),
  ]);
  const save = (folder: string, cwd: string) => {
    const directory = join(root, "home", ".pi", "agent", "sessions", folder);
    mkdirSync(directory, { recursive: true });
    const file = join(directory, `2026-12-29T00-00-00-000Z_${id(1)}.jsonl`);
    writeFileSync(file, `${JSON.stringify({ type: "session", id: id(1), cwd })}\n`);
    return file;
  };
  const old = save("--old--", "/none/old");
  const args = ["ada", "--harness", "pi"];
  assert.equal((await run(start, ...args)).code, 0);
  const command = launches().at(-1)!.at(-1)!;
  assert.ok(command.includes(` pi --fork ${old} --session-id ${id(1)} `), command);
  const time = Date.now() / 1000 + 60;
  utimesSync(save("--new--", root), time, time);
  assert.equal((await run(restart, ...args)).code, 0);
  assert.match(launches().at(-1)!.at(-1)!, / pi --session-id /);
});

test("a Vibe session whose folder was renamed is blocked until the user moves it", async (t) => {
  const { launches, root, run, sent } = workspace(t, (cwd) => [
    role("ada", { cwd }, { harness: "vibe", conversation: id(1) }),
  ]);
  const saved = join(root, "home", ".vibe", "logs", "session", "unified", id(1));
  mkdirSync(saved, { recursive: true });
  const works = (folder: string) =>
    writeFileSync(
      join(saved, "meta.json"),
      JSON.stringify({ environment: { working_directory: folder } }),
    );
  works("/none/old");
  const args = ["ada", "--harness", "vibe"];
  const reason =
    "Vibe still works in /none/old, which does not exist, so its commands fail. In its pane, run " +
    `/cd .. and then /cd ${root}, then run session restart ada --harness vibe`;
  for (const command of [start, start, readStatus]) {
    // eslint-disable-next-line no-await-in-loop
    const [session] = (await run(command, ...args)).report.sessions;
    assert.deepEqual([session.state, session.reason], ["blocked", reason]);
  }
  assert.equal(sent.length, 0);
  works(root);
  assert.equal((await run(start, ...args)).code, 0);
  assert.deepEqual([launches().length, sent.length], [1, 1]);
});

const VIBE = ["ada", "--harness", "vibe"];

test("Vibe starts with the relay of the kit, which names a new conversation", async (t) => {
  const { launches, ports, root, run, state } = workspace(t, (cwd) => [role("ada", { cwd })]);
  const words = () => {
    const all = shellWords(launches().at(-1)!.at(-1)!);
    return all.slice(all.indexOf("-I") - 1);
  };
  const bin = installVibe(root);
  ports.env = { ...ports.env, PATH: bin };
  assert.equal((await run(start, ...VIBE)).code, 0);
  const { conversation } = state.roles[0]!.sessions[0]!;
  const relay = [
    join(bin, "python3"),
    "-I",
    "-c",
    words()[3],
    join(bin, "vibe"),
    process.execPath,
    words()[6],
    root,
    join(bin, "vibe-app-server"),
    conversation,
  ];
  const mode = ["--approval-policy", "smart-approve", "--workdir", root];
  assert.match(words()[6]!, /\/vibe\.js$/);
  assert.deepEqual(words(), [...relay, "ada", "--", "--session-id", conversation, ...mode]);
  assert.equal((await run(restart, ...VIBE)).code, 0);
  assert.deepEqual(words(), [...relay, "--", "--resume", conversation, ...mode]);

  // Another kind of installation has no such files.
  rmSync(join(bin, "python3"));
  assert.equal((await run(restart, ...VIBE)).code, 0);
  assert.match(launches().at(-1)!.at(-1)!, / vibe --resume /);
});

test("a Vibe without a connection is reported, unless the wake service does not answer", async (t) => {
  const { clock, onLaunch, ports, run, sent, state } = workspace(t, (cwd) => [
    role("ada", { cwd }),
  ]);
  const { COORDINATION_KIT_SERVICE_SOCKET } = process.env;
  ports.env = { ...ports.env, COORDINATION_KIT_SERVICE_SOCKET };
  onLaunch(() => (state.roles[0]!.sessions[0]!.frontend = null));
  const began = clock.now();
  const { code, report } = await run(start, ...VIBE);
  assert.ok(clock.now() - began >= 10_000, "it waits for the connection");
  assert.deepEqual([code, codes(report)], [1, ["session-not-connected"]]);
  assert.match(report.problems[0].message, /Else run session restart ada --harness vibe\./);
  assert.deepEqual([report.sessions[0].state, sent.length], ["live", 1]);
  assert.deepEqual(codes((await run(readStatus, "ada")).report), ["session-not-connected"]);
  ports.env = { ...ports.env, COORDINATION_KIT_SERVICE_SOCKET: "/none" };
  assert.deepEqual(codes((await run(readStatus, "ada")).report), []);
});

const VIBE_TRUST = [
  [" Trust this folder?", " /w", "", " 1. Trust folder    2. Don't trust"],
  [
    " Trust folder or repository?",
    " /w/ada",
    " ↳ git repository: /w",
    "",
    " 1. Trust full repo    2. Trust folder    3. Don't trust",
  ],
].map((lines) => [...lines, "", " ↑↓/jk scroll  ←→ navigate  Enter select"].join("\n"));

for (const dialog of VIBE_TRUST) {
  test(`Vibe's question is left to the user: ${dialog.split("\n")[0]!.trim()}`, async (t) => {
    const { frontend, launches, onLaunch, root, run, sent } = workspace(t, (cwd) => [
      role("ada", { cwd }),
    ]);
    onLaunch((launched) => {
      const trusted = launches().at(-1)!.at(-1)!.endsWith(" --trust");
      launched.dialog = trusted ? null : dialog;
    });
    const asked = await run(start, ...VIBE);
    const reason =
      `Directory-trust prompt is waiting for the user. Ask the user whether to trust ${root}: they answer ` +
      `in the pane, or agree to --trust ${root}. Then run session start ada --harness vibe`;
    const { reason: given, state } = asked.report.sessions[0];
    assert.deepEqual([asked.code, state, given], [1, "blocked", reason]);
    assert.deepEqual([frontend("ada").received, sent.length], [[], 0]);
    assert.equal((await run(readStatus, "ada")).report.sessions[0].reason, reason);
    const again = await run(start, ...VIBE);
    assert.deepEqual([again.code, again.report.sessions[0].reason], [1, reason]);
    // The user answers in the pane.
    frontend("ada").dialog = null;
    assert.equal((await run(start, ...VIBE)).code, 0);
    assert.deepEqual([launches().length, sent.length], [1, 1]);

    await run(stop, "ada");
    assert.equal((await run(start, ...VIBE, "--trust", root)).code, 0);
    writeUserConfig({ trustedParents: [join(root, "..")] });
    assert.equal((await run(restart, ...VIBE)).code, 0);
    assert.equal(launches().length, 3);
  });
}

test("a quoted title of Vibe's trust question is no question", async (t) => {
  const { frontend, launches, root, run } = workspace(t, (cwd) => [role("ada", { cwd })]);
  assert.equal((await run(start, ...VIBE)).code, 0);
  const rule = "─".repeat(20);
  for (const title of ["Trust this folder?", "Trust folder or repository?"]) {
    for (const said of [
      `└ ${title}\n\n${rule}\n>\n${rule}\n ~/w   ctx`,
      `└ Done\n${rule}\n> ${title}\n${rule}\n ~/w   ctx`,
    ]) {
      frontend("ada").dialog = said;
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await run(readStatus, "ada")).report.sessions[0].state, "live", said);
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await run(start, ...VIBE, "--trust", root)).code, 0);
    }
  }
  assert.equal(launches().length, 1);
});

test("a Vibe whose app server ended is blocked, and the next start resumes its conversation", async (t) => {
  const { frontend, launches, run, state } = workspace(t, (cwd) => [role("ada", { cwd })]);
  assert.equal((await run(start, ...VIBE)).code, 0);
  const said = "└ App server closed unexpectedly. Press Ctrl+C to exit.";
  frontend("ada").said = said;
  const shown = async () => (await run(readStatus, "ada")).report.sessions[0];
  assert.equal((await shown()).state, "live", "a quote while the relay runs");
  state.roles[0]!.sessions[0]!.frontend = null;
  const { reason, state: seen } = await shown();
  assert.deepEqual(
    [seen, reason],
    [
      "blocked",
      "Vibe's app server ended, and its turn with it. Run session start ada --harness vibe",
    ],
  );
  assert.equal((await run(start, ...VIBE)).code, 0);
  assert.match(launches().at(-1)!.at(-1)!, / vibe --resume /);
});

const GROK = ["ada", "--harness", "grok"];
const GROK_TRUST =
  "      Do you trust the contents of this directory?\n      /w\n\n" +
  "      Yes, proceed      y\n      No, quit      n\n\n";

test("Grok starts behind the companion of the kit, and resumes with the settings of now", async (t) => {
  const grok = { effort: "high", model: "it's a model" };
  const { launches, root, run, state } = workspace(t, (cwd) => [role("ada", { cwd })], {
    harnesses: { grok },
  });
  const words = () => shellWords(launches().at(-1)!.at(-1)!);
  assert.equal((await run(start, ...GROK)).code, 0);
  const { conversation } = state.roles[0]!.sessions[0]!;
  const all = words();
  const shell = all.indexOf("/bin/sh");
  assert.deepEqual(all.slice(shell + 3, shell + 8), [
    ...["sh", process.execPath, all[shell + 5], root, JSON.stringify(grok)],
  ]);
  assert.match(all[shell + 5]!, /\/dist\/grok\.js$/);
  for (const setting of [
    `COORDINATION_KIT_GROK_SESSION_ID=${conversation}`,
    "GROK_DISABLE_AUTOUPDATER=1",
    "GROK_ASK_USER_QUESTION_TIMEOUT_ENABLED=false",
  ]) {
    assert.ok(all.includes(setting), setting);
  }
  const home = join(root, "home", ".grok");
  const own = `leader-kit-${conversation.slice(0, 8)}-`;
  const at = all.lastIndexOf("grok");
  /** The socket of the last launch, whose command goes on with OPTION. */
  const socketWith = (option: string) => {
    const [name, leader, flag, socket, ...rest] = words().slice(at, at + 6);
    assert.deepEqual([name, leader, flag], ["grok", "--leader", "--leader-socket"]);
    assert.deepEqual(rest, [option, conversation]);
    assert.ok(socket!.startsWith(join(home, own)), socket);
    return socket!;
  };
  const first = socketWith("--session-id");
  assert.match(all[all.indexOf("--rules") + 1]!, /first run `.* session join`/);
  assert.ok(!all.includes("--trust"));

  // The leader of the last launch can still run with the model of that one, and leaves its lock file.
  mkdirSync(home, { recursive: true });
  for (const file of [`${first}.lock`, join(home, "leader.sock.lock")]) {
    writeFileSync(file, "");
  }
  assert.equal((await run(restart, ...GROK)).code, 0);
  assert.notEqual(socketWith("--resume"), first);
  assert.deepEqual(readdirSync(home), ["leader.sock.lock"]);
});

test("Grok's question whether to trust the folder is left to the user", async (t) => {
  const { frontend, launches, onLaunch, root, run, sent } = workspace(t, (cwd) => [
    role("ada", { cwd }),
  ]);
  onLaunch((launched) => {
    const trusted = launches().at(-1)!.at(-1)!.endsWith(" --trust");
    launched.dialog = trusted ? null : GROK_TRUST;
  });
  const reason =
    `Directory-trust prompt is waiting for the user. Ask the user whether to trust ${root}: they answer ` +
    `in the pane, or agree to --trust ${root}. Then run session start ada --harness grok`;
  const asked = await run(start, ...GROK);
  const { reason: given, state } = asked.report.sessions[0];
  assert.deepEqual([asked.code, state, given], [1, "blocked", reason]);
  assert.deepEqual([frontend("ada").received, sent.length], [[], 0]);
  // The next start ends the window that asks.
  assert.equal((await run(start, ...GROK, "--trust", root)).code, 0);
  assert.deepEqual([launches().length, sent.length], [2, 1]);
});

test("status tells a Grok that waits for the user and one without a connection", async (t) => {
  const { frontend, ports, run, state } = workspace(t, (cwd) => [role("ada", { cwd })]);
  const { COORDINATION_KIT_SERVICE_SOCKET } = process.env;
  ports.env = { ...ports.env, COORDINATION_KIT_SERVICE_SOCKET };
  await run(start, ...GROK);
  for (const box of [
    "  ┃  ↑/↓ navigate · y copy      Enter:submit",
    "  ┃  3 (○) No, reject (type)",
  ]) {
    frontend("ada").said = box;
    // eslint-disable-next-line no-await-in-loop
    const [session] = (await run(readStatus, "ada")).report.sessions;
    assert.deepEqual([session.state, session.waitsForAnswer], ["live", true]);
  }
  frontend("ada").said = "Enter:submit and (○) No, reject";
  state.roles[0]!.sessions[0]!.frontend = null;
  const { report } = await run(readStatus, "ada");
  assert.deepEqual(
    [report.sessions[0].waitsForAnswer, codes(report)],
    [undefined, ["session-not-connected"]],
  );
  assert.match(report.problems[0].message, /several conversations open.*run session restart ada/);
});

test("Grok is stopped by a signal alone, once it is idle and its prompt is empty", async (t) => {
  const { clock, frontend, run } = workspace(t, (cwd) => [role("ada", { cwd })]);
  await run(start, ...GROK);
  const grok = frontend("ada");
  grok.busy = true;
  const began = clock.now();
  clock.at(began + 20_000, () => Object.assign(grok, { busy: false, draft: "SECRET" }));
  clock.at(began + 40_000, () => Object.assign(grok, { draft: "" }));
  const { report } = await run(stop, ...GROK);
  assert.ok(clock.now() - began >= 40_000);
  assert.deepEqual([report.sessions[0].endedBy, grok.received], ["sigterm", ["SIGTERM"]]);

  await run(start, ...GROK);
  Object.assign(frontend("ada"), { busy: true });
  const now = (await run(stop, ...GROK, "--now")).report.sessions[0];
  assert.deepEqual([now.endedBy, now.interrupted], ["sigterm", true]);
  assert.deepEqual(frontend("ada").received, ["SIGTERM"]);
});

test("status says that a Vibe waits for the user's answer", async (t) => {
  const { frontend, run } = workspace(t, (cwd) => [role("ada", { cwd })]);
  await run(start, ...VIBE);
  for (const key of ["cancel", "reject"]) {
    frontend("ada").said = `│   1. Red\n│ ↑↓/jk navigate  Enter select  Esc ${key}   \n└────`;
    // eslint-disable-next-line no-await-in-loop
    const [session] = (await run(readStatus, "ada")).report.sessions;
    assert.deepEqual([session.state, session.waitsForAnswer], ["live", true]);
  }
});

for (const harness of ["codex", "grok", "vibe", "pi"] as const) {
  test(`a ${harness} session that ends right after its launch is blocked, and the wakes stay paused`, async (t) => {
    for (const paneLeft of [true, false]) {
      const { clock, frontends, onLaunch, root, run, state } = workspace(t, (dir) => [
        role("ada", { cwd: dir }, { harness, conversation: id(1) }),
      ]);
      state.paused = true;
      onLaunch((launched) => {
        if (paneLeft) {
          launched.dialog = "Error: no such session.";
          launched.exit();
          return;
        }
        launched.pane.frontends = [];
        clock.at(clock.now() + 500, () => {
          launched.exit();
          frontends.pop();
        });
      });
      // eslint-disable-next-line no-await-in-loop
      const { code, report } = await run(start);
      assert.equal(code, 1);
      const [session] = report.sessions;
      assert.deepEqual([session.state, session.pane], ["blocked", paneLeft ? "%1" : undefined]);
      const told = paneLeft
        ? "Its pane ends with: Error: no such session. Read its pane, then run"
        : "Run";
      assert.deepEqual(report.problems, [
        {
          code: "session-blocked",
          message:
            `The session ended right after its launch. ${told} ` +
            `session start ada --harness ${harness}`,
          subject: `ada (${harness})`,
        },
        {
          code: "wakes-not-resumed",
          message:
            "still paused, so messages wake no session. Fix the other problems, then run " +
            "session start again",
          subject: "wakes",
        },
      ]);
      assert.deepEqual([report.wakes.paused, state.paused], [true, true]);
      const act = lastAct(join(root, ".coordination-kit/launch"), { conversation: id(1) });
      // Only the app server of Codex keeps the thread of a session that ended.
      assert.equal(act?.act, harness === "codex" ? "stopped" : undefined);
    }
  });
}

test("the configured model and effort go to a new conversation, and to Claude the effort always", async (t) => {
  const model = "it's $(a) model";
  const effort = "xhigh";
  const harnesses = Object.fromEntries(
    ["claude", "codex", "pi", "pi-roam", "vibe"].map((harness) => [harness, { effort, model }]),
  );
  for (const harness of ["claude", "pi", "vibe"]) {
    const { frontend, launches, run, state } = workspace(t, (dir) => [role("ada", { cwd: dir })], {
      harnesses,
    });
    const given = () => {
      const words = shellWords(launches().at(-1)!.at(-1)!);
      return ["--model", harness === "claude" ? "--effort" : "--thinking"].map((option) =>
        words.includes(option) ? words[words.indexOf(option) + 1] : undefined,
      );
    };
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await run(start, "--harness", harness)).code, 0);
    assert.deepEqual(given(), [model, effort], harness);
    frontend("ada").exit();
    state.roles[0]!.sessions[0]!.frontend = null;
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await run(start)).code, 0);
    const kept = harness === "claude" ? effort : undefined;
    assert.deepEqual([launches().length, given()], [2, [undefined, kept]], harness);
  }
  const { launches, ports, roam, run } = workspace(t, (dir) => [role("ada", { cwd: dir })], {
    harnesses,
  });
  const asked: object[] = [];
  ports.codexThreadStart = async (_socket, _cwd, _name, choice) => {
    asked.push(choice);
    return id(7);
  };
  await run(start, ...CODEX);
  await run(start, "--harness", "pi-roam");
  const created = roam.asked.find(({ op }) => op === "create") as {
    model?: string;
    thinking?: string;
  };
  assert.deepEqual(asked, [{ effort, model }]);
  assert.deepEqual([created.model, created.thinking], [model, effort]);
  // A resume before the first turn would set Codex's defaults.
  const words = shellWords(launches()[0]!.at(-1)!);
  assert.equal(words[words.indexOf("--model") + 1], model);
  assert.ok(words.includes(`model_reasoning_effort="${effort}"`));
});

test("a chosen model and effort go only to the sessions that the start creates", async (t) => {
  const { frontend, launches, run, state } = workspace(t, (dir) => [role("ada", { cwd: dir })], {
    harnesses: { claude: { effort: "low", model: "other" } },
  });
  const choice = { effort: "max", model: "opus" } as const;
  const chosen = command((ports, request) => runStart(ports, { ...request, choice }));
  const given = () => {
    const words = shellWords(launches().at(-1)!.at(-1)!);
    return ["--model", "--effort"].map((option) =>
      words.includes(option) ? words[words.indexOf(option) + 1] : undefined,
    );
  };
  assert.equal((await run(chosen, "--harness", "claude")).code, 0);
  assert.deepEqual(given(), ["opus", "max"]);
  await assert.rejects(run(chosen, "--harness", "claude"), /ada \(claude\) exists/);
  assert.equal(launches().length, 1);
  // Claude forgets the effort, so each launch passes the chosen one.
  frontend("ada").exit();
  state.roles[0]!.sessions[0]!.frontend = null;
  assert.equal((await run(start)).code, 0);
  assert.deepEqual(given(), [undefined, "max"]);
});

test("a model that Pi refuses is reported in its words", async (t) => {
  const { onLaunch, run } = workspace(t, (dir) => [role("ada", { cwd: dir })], {
    harnesses: { pi: { model: "nope" } },
  });
  onLaunch((launched) => {
    launched.dialog = 'Error: Model "nope" not found.\n\nPane is dead (status 1)';
    launched.exit();
  });
  const refused = await run(start, "--harness", "pi");
  assert.equal(refused.code, 1);
  assert.match(
    refused.report.problems[0].message,
    /its launch\. Its pane ends with: Error: Model "nope" not found\. Read its pane/,
  );
});

test("a resumed Claude session that ends at once is blocked in its words, without a wait for its prompt", async (t) => {
  const { clock, onLaunch, run } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
  ]);
  onLaunch((launched) => {
    launched.dialog = "error: unknown option '--nope'";
    launched.exit();
  });
  const began = clock.now();
  const { code, report } = await run(start);
  assert.equal(code, 1);
  assert.match(
    report.problems[0].message,
    /^The session ended right after its launch\. Its pane ends with: error: unknown option '--nope'\. Read its/,
  );
  assert.ok(clock.now() - began < 10000);
});

test("start refuses a managed runner without Delivery Kit and keeps the wakes paused", async (t) => {
  const { ports, run, state } = workspace(
    t,
    (dir) => [role("ada", { cwd: dir }, { harness: "claude", conversation: id(1) })],
    {
      delivery: { managed: true },
    },
  );
  delete ports.dk;
  state.paused = true;
  const { code, report } = await run(start);
  assert.equal(code, 1);
  assert.equal(report.sessions[0].state, "live");
  assert.equal(report.runner.action, "blocked");
  assert.match(report.runner.reason, /Workspace Delivery Kit CLI missing/);
  assert.deepEqual(codes(report), ["runner-blocked", "wakes-not-resumed"]);
  assert.equal(state.paused, true);
});

test("start rejects invalid settings, roles and notify addresses before it changes anything", async (t) => {
  const { ck, root, run, tmuxCalls } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
  const configure = (value: object) => writeSettings(root, value);
  await assert.rejects(run(start, "nobody", ...CLAUDE), /there is no project nobody/);
  configure({ mode: "full-auto" });
  await assert.rejects(run(start, ...CLAUDE), /launch\/mode: must be one of auto, bypass/);
  configure({ delivery: { notify: ["nobody"] } });
  await assert.rejects(
    run(start, ...CLAUDE),
    /\.json\/launch\/delivery\/notify: no role or project nobody/,
  );
  assert.deepEqual(tmuxCalls, []);
  assert.deepEqual(callsOf(ck, "joinSession"), []);
});

test("start names each Codex thread it launches or keeps, and a failure only adds a problem", async (t) => {
  const { ports, run } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { conversation: id(1) }, { conversation: id(2) }),
  ]);
  const named: string[][] = [];
  ports.codexThreadName = async (...args) => {
    named.push(args.slice(0, 3) as string[]);
    return "set";
  };
  const { code, report } = await run(start, ...CODEX);
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(named, [
    [SOCKET, id(1), "ada"],
    [SOCKET, id(2), "ada"],
  ]);
  assert.equal(report.sessions[0].nameStatus, "set");
  ports.codexThreadName = async () => {
    throw new Error("no answer");
  };
  const failed = await run(start, ...CODEX);
  assert.equal(failed.code, 1);
  assert.deepEqual(failed.report.problems[0], {
    code: "codex-thread-name-failed",
    message: "Codex thread name not set: no answer",
    subject: "ada (codex)",
  });
  assert.equal(failed.report.sessions[0].state, "live");
});

test("start gives a live session of an old window name the title of its role", async (t) => {
  const { frontend, launches, run, tmuxCalls } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { conversation: id(1) }, { harness: "claude", conversation: id(2) }),
  ]);
  assert.equal((await run(start)).code, 0);
  const titles = () => ["ada", "ada-2"].map((name) => frontend(name).pane.window);
  // The sessions of a role share the title, each in the tmux session of its harness.
  assert.deepEqual(titles(), ["ada", "ada"]);
  frontend("ada-2").pane.window = "ada-2";
  const { code, report } = await run(start);
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(titles(), ["ada", "ada"]);
  assert.equal(launches().length, 2);
  tmuxCalls.length = 0;
  await run(start);
  assert.ok(!tmuxCalls.some(([name]) => name === "rename-window"));
});

test("an occupied title hook reports a problem and keeps the live frontend", async (t) => {
  const { frontend, ports, run } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { conversation: id(1) }, { conversation: id(2) }),
  ]);
  const { tmux } = ports;
  ports.tmux = (args) =>
    args[0] === "show-options" && args.includes("%1") && args.at(-1)!.startsWith("pane-title")
      ? "occupied"
      : tmux!(args);
  const { code, report } = await run(start, ...CODEX);
  assert.equal(code, 1);
  assert.deepEqual(
    report.problems.map(({ code: found, subject }: any) => [found, subject]),
    [["codex-pane-hook-failed", "ada (codex)"]],
  );
  assert.ok(frontend("ada").running && frontend("ada-2").running);
});

test("a launch that is refused or cannot be verified is blocked and not instructed", async (t) => {
  const { launches, onLaunch, root, run, sent } = workspace(t, (dir) => [
    role("ada", { cwd: join(dir, "ada") }, { conversation: id(1) }),
  ]);
  const cwd = join(root, "ada");
  rmSync(cwd, { recursive: true });
  const missing = await run(start, ...CODEX);
  assert.equal(missing.report.problems[0].message, `working directory missing: ${cwd}`);
  assert.equal(launches().length, 0);
  mkdirSync(cwd);
  // Another process shows in the pane instead.
  onLaunch(({ process }) => (process.conversation = id(9)));
  const { report } = await run(start, ...CODEX);
  assert.deepEqual(codes(report), ["session-blocked"]);
  assert.match(report.problems[0].message, /identity is ambiguous/);
  assert.equal(report.sessions[0].startupMessage.state, "not-sent");
  assert.deepEqual(sent, []);
});

/** Pi's question whether to trust DIRECTORY, wrapped to 80 columns. */
const piQuestion = (directory: string): string =>
  [
    "─".repeat(80),
    " Trust project folder?",
    ` ${directory}`,
    " This allows pi to load .pi settings and resources, install missing project",
    " packages, and execute project extensions.",
    " → Trust",
    `   Trust parent folder (${join(directory, "..")})`,
    "   Trust (this session only)",
    "   Do not trust",
    "   Do not trust (this session only)",
    " ↑↓ navigate  enter select  escape/ctrl+c cancel",
  ].join("\n");

test("Pi's trust question is answered only when the user agrees, and holds back its identity", async (t) => {
  const { frontend, launches, onLaunch, ports, root, run, sent, state } = workspace(t, (dir) => [
    role("ada", { cwd: dir }),
  ]);
  // Pi loads the extension, which proves the session, only after the answer.
  let asked = root;
  onLaunch((launched) => {
    const [member] = state.roles[0]!.sessions;
    const proof = member!.frontend;
    member!.frontend = null;
    launched.dialog = piQuestion(asked);
    const receive = launched.receive.bind(launched);
    launched.receive = (key) => {
      receive(key);
      if (key === "Enter") {
        member!.frontend = proof;
      }
    };
  });
  const PI = ["--harness", "pi"];
  const chosen = command((own, request) => runStart(own, { ...request, choice: { model: "m" } }));
  const refused = await run(chosen, ...PI);
  assert.deepEqual(codes(refused.report), ["directory-not-trusted"]);
  // The session exists from here on, so its next start takes no model.
  assert.match(refused.report.problems[0].message, /start --harness pi --trust /);
  assert.deepEqual([frontend("ada").received, sent.length], [[], 0]);

  // The next start goes on at the question that the first one left.
  const agreed = await run(start, ...PI, "--trust", root);
  assert.equal(agreed.code, 0, JSON.stringify(agreed.report.problems));
  assert.deepEqual(frontend("ada").received, ["Enter"]);
  assert.deepEqual([launches().length, sent.length], [1, 1]);

  // A question about another directory is the user's.
  frontend("ada").exit();
  asked = join(root, "elsewhere");
  const other = await run(start, ...PI, "--trust", root);
  assert.match(other.report.problems[0].message, /Directory-trust prompt is waiting for the user/);
  assert.deepEqual(frontend("ada").received, []);

  // The answer at the terminal starts the session at once.
  frontend("ada").exit();
  asked = root;
  ports.ask = async () => "y";
  assert.equal((await run(start, ...PI)).code, 0);

  // So does a trusted parent, without a question.
  frontend("ada").exit();
  ports.ask = async () => assert.fail("asked");
  writeUserConfig({ trustedParents: [join(root, "..")] });
  assert.equal((await run(start, ...PI)).code, 0);
  assert.deepEqual(frontend("ada").received, ["Enter"]);
});

test("Pi's trust answer requires the complete known dialog and leaves changes to the user", async (t) => {
  const changes = [
    (question: string) =>
      question.replace(" ↑↓ navigate", " It also allows network access.\n ↑↓ navigate"),
    (question: string) => question.replace("   Do not trust\n", "   Deny access\n"),
    (question: string) =>
      question.replace("   Trust (this session only)", " → Trust (this session only)"),
    (question: string) => `${question}\nLater output`,
  ];
  for (const change of changes) {
    const { frontend, onLaunch, root, run, state } = workspace(t, (dir) => [
      role("ada", { cwd: dir }),
    ]);
    onLaunch((launched) => {
      const [member] = state.roles[0]!.sessions;
      member!.frontend = null;
      launched.dialog = change(piQuestion(root));
    });
    // eslint-disable-next-line no-await-in-loop
    const result = await run(start, "--harness", "pi", "--trust", root);
    assert.equal(result.code, 1);
    assert.match(
      result.report.problems[0].message,
      /Directory-trust prompt is waiting for the user/,
    );
    assert.deepEqual(frontend("ada").received, []);
  }
});

test("a frontend that shows only after a moment is still verified and instructed", async (t) => {
  const { clock, onLaunch, run, sent } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { conversation: id(1) }),
  ]);
  onLaunch((frontend) => {
    frontend.pane.frontends = [];
    clock.at(clock.now() + 1000, () => (frontend.pane.frontends = [frontend.process]));
  });
  const { code, report } = await run(start, ...CODEX);
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.equal(sent.length, 1);
});

test("a start that is cut off leaves nothing that blocks the next one", async (t) => {
  const { frontend, frontends, launches, root, run, sent, state } = workspace(t, (dir) => [
    role(
      "ada",
      { cwd: dir },
      { harness: "claude", conversation: id(1) },
      { harness: "claude", conversation: id(2) },
      { harness: "claude", conversation: id(3) },
    ),
  ]);
  assert.equal((await run(start, ...CLAUDE)).code, 0);
  const files = join(root, ".coordination-kit/launch/session-frontends");
  // The computer stopped: every process is gone, and one window too.
  frontends.forEach((found) => found.exit());
  frontends.splice(frontends.indexOf(frontend("ada-3")), 1);
  // Files that a command was writing, among them those of a process with this PID.
  writeFileSync(join(files, `${id(1)}.mcp.json.${process.pid}.tmp`), "{");
  // Only an old one of a dead process goes: a young one can be of a process outside a sandbox.
  const temp = (file: string, pid: number) => `${id(1)}.${file}.json.${pid}.tmp`;
  for (const [name, age] of [
    [temp("owed", 2 ** 30), 7200],
    [temp("effort", process.pid), 7200],
    [temp("regroup", 2 ** 30), 0],
  ] as const) {
    writeFileSync(join(files, name), "{");
    utimesSync(join(files, name), Date.now() / 1000 - age, Date.now() / 1000 - age);
  }
  writeFileSync(join(files, `${id(1)}.mcp.json`), "{");
  const instructions = join(root, ".coordination-kit/launch/startup-instructions");
  for (const name of readdirSync(instructions)) {
    writeFileSync(join(instructions, name), "Sess");
  }
  // A regroup that waited for the session, and the record of a process whose PID is used again.
  writeFileSync(
    join(files, `${id(2)}.regroup.json`),
    JSON.stringify({ at: "2026-12-20T00:00:00.000Z", action: "scheduled" }),
  );
  writeFileSync(
    join(files, `${id(2)}.registration.json`),
    JSON.stringify({ registration: "session_1", directory: root, at: "then", pid: 104 }),
  );
  // The items stay with the sessions until another takes them.
  state.work = { ada: { items: ["ada:ada-0001"], lost: [] } };
  sent.length = 0;
  const { code, report } = await run(start, ...CLAUDE);
  assert.deepEqual(
    [temp("owed", 2 ** 30), temp("effort", process.pid), temp("regroup", 2 ** 30)].map((name) =>
      existsSync(join(files, name)),
    ),
    [false, true, true],
  );
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.ok(report.sessions.every(({ state: found }: any) => found === "live"));
  assert.deepEqual(
    launches()
      .slice(3)
      .map(([command]) => command)
      .toSorted(),
    ["new-window", "respawn-pane", "respawn-pane"],
  );
  assert.equal(sent.length, 3);
  const bodies = sent.map((args) => args.body);
  assert.match(bodies[0]!, /Your work items: ada:ada-0001/);
  // The instructions that the earlier start cut short are whole again.
  assert.match(bodies[2]!, /\nNow:[^]*\nEnd of the startup instructions\.\n$/);
  const status = (await run(readStatus, "--name", "ada-2")).report;
  assert.equal(status.sessions[0].regroup, undefined);
});

test("a live session that is owed its instructions gets them from the next start", async (t) => {
  const { launches, root, run, sent } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }, { conversation: id(2) }),
  ]);
  assert.equal((await run(start, ...CLAUDE)).code, 0);
  assert.equal((await run(start, ...CODEX)).code, 0);
  const stateDir = join(root, ".coordination-kit/launch");
  const work = { items: [], lost: [{ item: "ada:ada-0001", session: "ada-9" }] };
  for (const [index, harness] of [CLAUDE, CODEX].entries()) {
    const conversation = id(index + 1);
    assert.equal(
      owedInstructions(stateDir, conversation),
      null,
      "stored instructions are not owed",
    );
    // The earlier start was interrupted before it sent them.
    oweInstructions(stateDir, conversation, work);
    sent.length = 0;
    // A continued Claude session also gets its group verified.
    for (const action of [index ? "kept" : "continued", "kept"]) {
      // eslint-disable-next-line no-await-in-loop
      const { code, report } = await run(start, ...harness);
      assert.equal(code, 0, JSON.stringify(report.problems));
      assert.equal(report.sessions[0].action, action);
      assert.equal(sent.length, 1);
    }
    const body = sent[0]!.body;
    assert.match(body, /ada:ada-0001/, "the losses that the first start read are kept");
  }
  assert.equal(launches().length, 2);
});

test("a live Claude session that waits at an unknown dialog blocks start and status", async (t) => {
  const { frontend, run } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
  ]);
  assert.equal((await run(start, ...CLAUDE)).code, 0);
  frontend("ada").dialog =
    "Trust this folder?\n/w\nThis folder configures hooks\n❯ No, exit\n  Yes, I trust this folder";
  const again = await run(start, ...CLAUDE);
  assert.equal(again.code, 1);
  assert.match(again.report.problems[0].message, /Directory-trust prompt is waiting for the user/);
  const { report } = await run(readStatus, "--name", "ada");
  assert.equal(report.sessions[0].state, "blocked");
  const none = await run(readStatus, "--harness", "vibe");
  assert.deepEqual(none.report.sessions, []);
});

test("a Claude session that asks the user a question is live and no problem", async (t) => {
  const { frontend, run } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
  ]);
  assert.equal((await run(start, ...CLAUDE)).code, 0);
  const review = QUESTION_DIALOG.replace("Ask · Colour", "Ask  Fruits   Size   Submit")
    .replace("1. Red", "1. Submit answers")
    .replace("navigate ·", "navigate · ←/→ to switch ·");
  for (const dialog of [QUESTION_DIALOG, review]) {
    frontend("ada").dialog = dialog;
    // eslint-disable-next-line no-await-in-loop
    const { report } = await run(readStatus, "--name", "ada");
    assert.ok(!codes(report).includes("session-blocked"));
    assert.deepEqual([report.sessions[0].state, report.sessions[0].waitsForAnswer], ["live", true]);
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await run(start, ...CLAUDE)).code, 0);
  }
  // A question that the conversation quotes does not hide another dialog below it.
  frontend("ada").dialog =
    `${QUESTION_DIALOG}\n  Allow this command?\n  ❯ 1. Yes\n    2. No\n  Esc to cancel`;
  const { report } = await run(readStatus, "--name", "ada");
  assert.equal(report.sessions[0].state, "blocked");
  assert.match(report.problems[0].message, /unrecognized prompt/);
});

test("no launch inherits the identity of the session that started the tmux server", async (t) => {
  const { launches, run } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
  for (const harness of [CLAUDE, CODEX]) {
    // eslint-disable-next-line no-await-in-loop
    await run(start, ...harness);
    for (const name of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"]) {
      assert.ok(launches().at(-1)!.at(-1)!.includes(` -u ${name} `), name);
    }
  }
});

test("start, stop and regroup wait for a command that holds the lifecycle lock", async (t) => {
  const { ports, root, run } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
  const lock = join(root, ".coordination-kit/launch/lifecycle.lock");
  const released = join(root, "released");
  mkdirSync(join(root, ".coordination-kit/launch"), { recursive: true });
  const { tmux } = ports;
  ports.tmux = (args) => {
    assert.ok(existsSync(released), "the command ran while the lock was held");
    return tmux!(args);
  };
  for (const [command, ...args] of [
    [start, ...CLAUDE],
    [regroup, "--all"],
    [stop, "--all"],
  ] as [typeof start, ...string[]][]) {
    const holder = spawn("flock", [
      ...[lock, "sh", "-c", 'echo held; sleep 0.3; touch "$1"', "sh", released],
    ]);
    // eslint-disable-next-line no-await-in-loop
    await once(holder.stdout, "data");
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(command, ...args);
    assert.equal(code, 0, JSON.stringify(report.problems));
    assert.ok(existsSync(released));
    rmSync(released);
  }
});

test("Codex records its trust below a trusted parent, and asks only about the rest", async (t) => {
  const { ports, root, run } = workspace(t, (dir) => [role("ada", { cwd: join(dir, "src/ada") })]);
  const granted: string[] = [];
  ports.codexTrust = async (_socket, directory, grant) => {
    if (grant) {
      granted.push(directory);
    }
    return granted.includes(directory);
  };
  writeUserConfig({ trustedParents: [join(root, "src")] });
  ports.ask = undefined;
  const refused = await run(start, ...CODEX);
  assert.ok(refused.report.problems[0].message.endsWith(`--harness codex --trust ${root}`));
  assert.deepEqual(granted, []);
  const { code, report } = await run(start, ...CODEX, "--trust", root);
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(granted, [root, join(root, "src/ada")]);
});

test("Codex launches only where it trusts the working directory or the user agrees", async (t) => {
  const { frontends, ports, root, run, state } = workspace(t, (dir) => [
    // One role needs a new conversation, and the other resumes one.
    role("ada", { cwd: join(dir, "ada") }),
    role("eve", { cwd: join(dir, "eve") }, { conversation: id(1) }),
    role("ops", { cwd: dir }),
  ]);
  const [ada, eve] = [join(root, "ada"), join(root, "eve")];
  const trusted = new Set([root]);
  const granted: string[] = [];
  ports.codexTrust = async (_socket, directory, grant) => {
    if (grant) {
      granted.push(directory);
      trusted.add(directory);
    }
    return trusted.has(directory);
  };
  const created: string[] = [];
  ports.codexThreadStart = async (_socket, cwd) => {
    assert.ok(trusted.has(cwd));
    created.push(cwd);
    return id(900 + created.length);
  };
  ports.ask = undefined;
  const command = [
    `run node ${root}/node_modules/@andornaut/coordination-kit/dist/cli.js --workspace ${root} ` +
      "session start --harness codex",
    ...[ada, eve].map((path) => `--trust ${path}`),
  ].join(" ");
  const first = await run(start, ...CODEX);
  assert.deepEqual(codes(first.report), ["directory-not-trusted", "directory-not-trusted"]);
  for (const { message } of first.report.problems) {
    assert.ok(message.endsWith(command), message);
  }
  assert.deepEqual([created, granted], [[root], []]);
  assert.deepEqual(
    frontends.map(({ process }) => process.cwd),
    [root],
    "only the trusted role starts",
  );
  // The working directory needs its own agreement, and nothing is recorded without all of them.
  const partial = await run(start, "ada", ...CODEX, "--trust", root);
  assert.deepEqual(codes(partial.report), ["directory-not-trusted"]);
  assert.ok(partial.report.problems[0].message.includes(`does not trust ${ada}. Ask the user`));
  assert.deepEqual([created, granted, frontends.length], [[root], [], 1]);
  await assert.rejects(run(start, "ops", ...CODEX, "--trust", ada), /no selected session uses/);
  const questions: string[] = [];
  ports.ask = async (question) => {
    questions.push(question);
    return "y";
  };
  const agreed = await run(start, ...CODEX, "--trust", root);
  assert.equal(agreed.code, 0, JSON.stringify(agreed.report.problems));
  assert.deepEqual(questions, [
    `Trust ${ada}, ${eve}, with any skills and plugins in there, for codex? [y/N] `,
  ]);
  assert.deepEqual(granted, [ada, eve]);
  assert.deepEqual(created, [root, root]);
  assert.equal(frontends.length, 3);
  // A running session needs no trust, and a grant that Codex does not keep starts nothing.
  ports.codexTrust = async () => false;
  assert.equal((await run(start, "eve", ...CODEX)).code, 0);
  frontends.find(({ pane }) => pane.window === "eve")!.exit();
  const lost = await run(start, "eve", ...CODEX);
  assert.match(lost.report.problems[0].message, /did not record that it trusts/);
  ports.codexTrust = async () => {
    throw new Error("no answer");
  };
  assert.match((await run(start, "eve", ...CODEX)).report.problems[0].message, /no answer/);
  assert.equal(frontends.filter(({ running: runs }) => runs).length, 2);
  assert.equal(state.roles[0]!.sessions.length, 1);
});

test("a Codex start needs the app server first, and one that does not start creates nothing", async (t) => {
  const { frontends, ports, run, state } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
  ports.codexServerStart = () => {
    throw new Error("The Codex app server did not start: no binary");
  };
  await assert.rejects(run(start, "ada", ...CODEX), /app server did not start: no binary$/);
  assert.deepEqual([frontends.length, state.roles[0]!.sessions.length], [0, 0]);
  let started = false;
  ports.codexServerStart = () => {
    started = true;
  };
  ports.codexTrust = async () => {
    assert.ok(started);
    return true;
  };
  assert.equal((await run(start, "ada", ...CODEX)).code, 0);
  assert.equal(frontends.length, 1);
});

test("only a Codex session needs the path of the control socket", async (t) => {
  const { launches, ports, run, state } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
    role("eve", { cwd: dir }, { conversation: id(2) }),
    role("ops", { cwd: dir }),
  ]);
  const reason = "HOME is not set";
  state.codexControlSocket = { reason };
  ports.codexServerStart = () => assert.fail("the app server started");
  assert.equal((await run(start, "ops", "--harness", "pi")).code, 0);
  assert.doesNotMatch(launches()[0]!.at(-1)!, /CODEX_CONTROL_SOCKET=/);
  await assert.rejects(run(start, "ops", ...CODEX), {
    code: "codex-control-socket-invalid",
    message: reason,
  });
  const { code, report } = await run(start);
  assert.equal(code, 1);
  assert.deepEqual(
    report.sessions.map((session: any) => [session.address, session.state, session.reason]),
    [
      ["ada", "live", undefined],
      ["eve", "blocked", reason],
      ["ops", "live", undefined],
    ],
  );
  assert.equal(launches().length, 2);
  assert.doesNotMatch(launches()[1]!.at(-1)!, /CODEX_CONTROL_SOCKET=/);
});

test("sessions renamed while they were stopped start in their panes, under their new names", async (t) => {
  const { frontend, frontends, launches, ports, run, state } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { conversation: id(1) }),
    role("ops", { cwd: dir }, { harness: "claude", conversation: id(2) }),
  ]);
  const threads: string[][] = [];
  ports.codexThreadName = async (_socket, conversation, name) => {
    threads.push([conversation, name]);
    return "set";
  };
  for (const args of [
    ["ada", ...CODEX],
    ["ops", ...CLAUDE],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await run(start, ...args);
  }
  const panes = frontends.map(({ pane }) => pane.pane);
  frontends.forEach((found) => found.exit());
  const { cwd } = state.roles[0]!;
  state.roles = [
    role("eve", { cwd }, { conversation: id(1) }),
    role("eve/ops", { cwd }, { harness: "claude", conversation: id(2) }),
  ];
  threads.length = 0;
  for (const args of [
    ["eve", ...CODEX],
    ["eve/ops", ...CLAUDE],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(start, ...args);
    assert.equal(code, 0, JSON.stringify(report.problems));
  }
  assert.deepEqual(
    frontends.map(({ pane }) => [pane.pane, pane.window, pane.name]),
    [
      [panes[0], "eve", "eve"],
      [panes[1], "eve-ops", "eve-ops"],
    ],
  );
  assert.deepEqual(threads, [[id(1), "eve"]]);
  const relaunched = launches().slice(2);
  assert.deepEqual(
    relaunched.map(([command]) => command),
    ["respawn-pane", "respawn-pane"],
  );
  assert.ok(relaunched[1]!.at(-1)!.includes(" --name eve-ops "));
  // The dead pane of another conversation stays, and the session gets a window of its own.
  frontend("eve").exit();
  Object.assign(frontend("eve").pane, { window: "other", conversation: id(9) });
  assert.equal((await run(start, "eve", ...CODEX)).code, 0);
  assert.equal(launches().at(-1)![0], "new-window");
});

test("workspaces that share a tmux session leave each other's windows alone", async (t) => {
  for (const harness of ["claude", "codex"] as const) {
    // A workspace of one project has no suffix.
    const { frontend, frontends, launches, run, signals, tmuxCalls } = workspace(t, (dir) => [
      role("ada", { cwd: dir }, { harness, conversation: id(1) }),
    ]);
    // Another root's running and ended session of the same name, and windows of the user.
    const theirs = (pane: string, conversation: string, fields: Partial<Pane>) => {
      const process = {
        pid: Number(pane.slice(1)),
        startTime: "1",
        harness,
        conversation,
        cwd: "/elsewhere",
      };
      const found = new Frontend(
        { pane, tmuxSession: harness, window: "ada", frontends: [process], ...fields },
        process,
      );
      if (fields.frontends) {
        found.running = false;
      }
      frontends.push(found);
      return found;
    };
    const marked = (conversation: string) => ({
      name: "ada",
      harness,
      conversation,
      marker: marker("ada", harness, conversation),
    });
    const others = [
      theirs("%91", id(91), marked(id(91))),
      theirs("%92", id(92), { ...marked(id(92)), dead: true, frontends: [] }),
      theirs("%93", id(93), { dead: true, frontends: [] }),
      theirs("%94", id(94), { shell: true, frontends: [] }),
      theirs("%95", id(95), {}),
    ];
    const before = structuredClone(others.map(({ pane }) => pane));
    const steps: [typeof start, string[], string][] = [
      [start, ["--harness", harness], "new-window"],
      [restart, ["--all"], "respawn-pane"],
      [stop, ["--all"], ""],
      [start, [], "new-window"],
      [stop, ["ada", "--now"], ""],
    ];
    for (const [command, args, launch] of steps) {
      const count = launches().length;
      // eslint-disable-next-line no-await-in-loop
      const { code, report } = await run(command, ...args);
      assert.equal(code, 0, JSON.stringify(report.problems));
      assert.equal(launches().slice(count)[0]?.[0] ?? "", launch);
      assert.equal(report.sessions.length, 1);
      if (launch) {
        assert.deepEqual(
          [frontend("ada").pane.tmuxSession, report.sessions[0].tmuxSession],
          [harness, harness],
        );
      }
    }
    assert.deepEqual(
      others.map(({ pane }) => pane),
      before,
    );
    assert.ok(others.every(({ received }) => received.length === 0));
    assert.ok(signals.every(([pid]) => pid > 95));
    // Only the place of a new window refers to theirs.
    const panes = before.flatMap(({ pane }) => [pane, `@${pane.slice(1)}`]);
    assert.ok(
      tmuxCalls.every(
        ([name, ...args]) => name === "new-window" || !args.some((arg) => panes.includes(arg)),
      ),
    );
  }
});

test("start moves a session to the tmux session that a second project gives the workspace", async (t) => {
  const { frontend, launches, root, run } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
  ]);
  assert.equal((await run(start)).code, 0);
  const projects = { ada: { path: "." }, bob: { path: "bob" } };
  writeFileSync(join(root, "coordination-kit.json"), JSON.stringify({ projects, schema: 4 }));
  const status = (await run(readStatus)).report;
  assert.deepEqual(status.problems, []);
  assert.deepEqual([status.sessions[0].state, status.sessions[0].tmuxSession], ["live", "claude"]);
  const kept = await run(start);
  assert.deepEqual([kept.code, kept.report.sessions[0].action], [0, "kept"]);
  assert.equal(kept.report.sessions[0].tmuxSession, "claude-ada");
  assert.equal(launches().length, 1);
  // After a move of the workspace, a window with a shell can still be open in the old tmux session.
  const { pane } = frontend("ada");
  frontend("ada").exit();
  Object.assign(pane, { dead: false, shell: true, tmuxSession: "claude-old" });
  const started = await run(start);
  assert.deepEqual([started.code, started.report.sessions[0].action], [0, "started"]);
  assert.equal(frontend("ada").pane.tmuxSession, "claude-ada");
  assert.equal(launches().at(-1)![0], "respawn-pane");
});

test("a blocked session without a reason still gets one in its problem", () => {
  const [found] = blockedProblems(
    [{ address: "project", harness: "claude", state: "blocked" }],
    null,
  );
  assert.equal(found!.message, "The session could not be verified. Inspect its pane");
});

test("a connector configuration that cannot be written blocks only its session, before the join", async (t) => {
  const { ck, root, run } = workspace(t, (dir) => [
    role("ada", { cwd: join(dir, "ada") }, { harness: "claude", conversation: id(1) }),
    role("ops", { cwd: dir }, { harness: "claude", conversation: id(2) }),
  ]);
  mkdirSync(join(root, `.coordination-kit/launch/session-frontends/${id(1)}.mcp.json`), {
    recursive: true,
  });
  const { code, report } = await run(start, ...CLAUDE);
  assert.equal(code, 1);
  assert.deepEqual(
    report.sessions.map(({ name, state }: any) => [name, state]),
    [
      ["ada", "blocked"],
      ["ops", "live"],
    ],
  );
  assert.match(report.sessions[0].reason, /mcp\.json is not an owned file/);
  assert.deepEqual(
    callsOf(ck, "joinSession").map(([joined]) => (joined as Session).conversation),
    [id(2)],
  );
});
