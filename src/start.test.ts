import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test } from "vitest";

import { workspaceDk } from "./delivery-runner.ts";
import { blockedProblems } from "./lifecycle-report.ts";
import { owedInstructions, oweInstructions } from "./owed-instructions.ts";
import { classifyPane } from "./pane-prompt.ts";
import { runRegroup } from "./regroup.ts";
import { runSessionCommand } from "./sessions.ts";
import { confirmChannelPrompts, reconcileRunner, runStart } from "./start.ts";
import { runStop } from "./stop.ts";
import { command } from "./testing/command.ts";
import { callsOf, crew } from "./testing/coordination-kit.ts";
import { QUESTION_DIALOG } from "./testing/fake-claude.ts";
import { codes, id, SOCKET, workspace } from "./testing/workspace.ts";
import type { Env, Tmux } from "./types.ts";

const regroup = command(runRegroup, "regroup");
const sessions = command(runSessionCommand);
const start = command(runStart, "start");
const stop = command(runStop, "stop");
const root = "/workspace";
const notify = ["games-workspace"];
const atRoot = ["--root", root];
const nativeEnv = {
  CLAUDE_CODE_SESSION_ID: "fixture-claude",
  CODEX_THREAD_ID: "fixture-codex",
};
const stopped = {
  runner: {
    status: "not running",
    runnerLockHeld: false,
    loopLockHeld: false,
    identity: null,
  },
};
const runner = {
  status: "running",
  runnerLockHeld: true,
  loopLockHeld: true,
  identity: { pid: 5151 },
  identityStatus: "current",
};
const running = { runner };
const receipt = { schema: 1, started: true, method: "spawn", pid: 5151 };

function runnerPorts(replies: unknown[]) {
  const calls: { args: string[]; env: Env | undefined }[] = [];
  return {
    calls,
    env: { ...nativeEnv, SSH_AUTH_SOCK: "/caller/socket", PATH: "/bin" },
    dk: (args: string[], env?: Env) => {
      calls.push({ args, env });
      assert.ok(replies.length, `unexpected Delivery Kit call: ${args.join(" ")}`);
      return { status: 0, stdout: JSON.stringify(replies.shift()) };
    },
  };
}

test("startup preserves busy and idle incumbents and never invokes runner controls", () => {
  for (const idle of [true, false]) {
    const ports = runnerPorts([{ runner: { ...runner, idle } }]);
    assert.deepEqual(reconcileRunner(ports, root, notify), {
      pid: 5151,
      action: "kept",
    });
    assert.deepEqual(
      ports.calls.map(({ args }) => args),
      [["status", ...atRoot]],
    );
  }
});

test("startup refuses ambiguous lock state before spawning", () => {
  for (const status of [
    { ...runner, identity: null },
    { ...runner, identityStatus: "unattested" },
    { ...runner, identityStatus: "stale", runnerLockHeld: false },
    { ...runner, loopLockHeld: false },
    { ...stopped.runner, loopLockHeld: undefined },
    { ...stopped.runner, status: "running" },
    // Delivery Kit reports status and no running boolean.
    { ...stopped.runner, status: undefined, running: false },
  ]) {
    const ports = runnerPorts([{ runner: status }]);
    assert.equal(reconcileRunner(ports, root, notify).action, "blocked");
    assert.equal(ports.calls.length, 1);
  }
});

test(
  "a missing runner starts once through Delivery Kit with notify, " +
    "without SSH_AUTH_SOCK or native identity",
  () => {
    const ports = runnerPorts([stopped, receipt, running]);
    assert.deepEqual(reconcileRunner(ports, root, notify), {
      pid: 5151,
      action: "started",
    });
    assert.deepEqual(
      ports.calls.map(({ args }) => args),
      [
        ["status", ...atRoot],
        ["runner", "start", ...atRoot, "--notify", "games-workspace"],
        ["status", ...atRoot],
      ],
    );
    for (const { env } of ports.calls) {
      assert.deepEqual(env, { PATH: "/bin" });
    }
    assert.deepEqual(ports.env, {
      ...nativeEnv,
      SSH_AUTH_SOCK: "/caller/socket",
      PATH: "/bin",
    });
  },
);

test("startup requires an exact receipt and the same running PID with both locks", () => {
  const scenarios: [unknown, unknown, RegExp][] = [
    [{ ...receipt, started: false }, running, /exact startup receipt/],
    [{ ...receipt, method: "other" }, running, /exact startup receipt/],
    [receipt, { apps: [] }, /did not describe the runner/],
    [receipt, { runner: { ...runner, identity: { pid: 5152 } } }, /PID differs/],
    [receipt, { runner: { ...runner, loopLockHeld: false } }, /loop lock/],
    [receipt, { runner: { ...runner, identityStatus: "unattested" } }, /identity is not current/],
  ];
  for (const [startReceipt, status, reason] of scenarios) {
    const ports = runnerPorts([stopped, startReceipt, status]);
    const result = reconcileRunner(ports, root, notify);
    assert.equal(result.action, "blocked");
    assert.match(String(result.reason), reason);
    assert.ok(ports.calls.length <= 3, "startup must never retry on ambiguity");
  }
});

const dialog = (option = "❯ 1. I am using this for local development") =>
  [
    " WARNING: Loading development channels",
    "",
    " --dangerously-load-development-channels is for local channel development only.",
    "",
    " Channels: server:coordination-kit",
    "",
    ` ${option}`,
    "   2. Exit",
    "",
    " Enter to confirm · Esc to cancel",
  ].join("\n");

test("only the exact highlighted channel dialog is confirmable", () => {
  assert.equal(classifyPane(dialog()), "channels");
  assert.equal(classifyPane(dialog("  1. I am using this for local development")), "other-prompt");
  assert.equal(
    classifyPane(dialog().replace("server:coordination-kit", "server:other")),
    "other-prompt",
  );
  assert.equal(classifyPane(`${dialog()}\n> draft text`), "other-prompt");
  assert.equal(classifyPane("Do you trust the files in this folder?\n❯ 1. Yes\n  2. No"), "trust");
  assert.equal(
    classifyPane(
      "WARNING: Claude Code running in Bypass Permissions mode\n❯ 1. No, exit\n  2. Yes, I accept",
    ),
    "other-prompt",
  );
  assert.equal(classifyPane("Welcome back\n"), "none");
});

function fakeClock() {
  let now = 0;
  return { now: () => now, sleep: async (ms: number) => void (now += ms) };
}

test("channel confirmation sends one Enter and never answers other prompts", async () => {
  const sent: string[][] = [];
  const screens: Record<string, string[]> = {
    "%1": [dialog(), dialog(), "Welcome back"],
    "%2": ["Do you trust the files in this folder?\n❯ 1. Yes"],
    "%3": ["loading"],
  };
  const tmux = ((args: string[]) => {
    if (args[0] === "send-keys") {
      return void sent.push(args);
    }
    const queue = screens[String(args.at(-1))]!;
    return queue.length > 1 ? queue.shift() : queue[0];
  }) as Tmux;
  const results = await confirmChannelPrompts({ tmux, ...fakeClock() }, 5000, [
    { name: "a", pane: "%1" },
    { name: "b", pane: "%2" },
    { name: "c", pane: "%3" },
  ]);
  assert.deepEqual(sent, [["send-keys", "-t", "%1", "Enter"]]);
  const byName = Object.fromEntries(results.map((r) => [r.name, r]));
  assert.deepEqual([byName.a?.done, byName.a?.blocked], [true, undefined]);
  assert.match(String(byName.b?.blocked), /Directory-trust/);
  assert.match(String(byName.c?.blocked), /not observed/);
});

test("Delivery Kit runs from the workspace root install and a missing install fails the call", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "workspace-kit-dk-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  const dk = workspaceDk(dir, 30000);
  assert.throws(() => dk(["status"], {}), /Workspace Delivery Kit CLI missing/);
  const kit = join(dir, "node_modules/@andornaut/delivery-kit");
  mkdirSync(join(kit, "dist"), { recursive: true });
  writeFileSync(join(kit, "dist/cli.js"), "console.log(JSON.stringify(process.argv.slice(2)));");
  assert.throws(() => dk(["status"], {}), /Workspace Delivery Kit CLI missing/);
  writeFileSync(
    join(kit, "package.json"),
    JSON.stringify({
      name: "@andornaut/delivery-kit",
      version: "15.0.0",
      bin: { "delivery-kit": "dist/cli.js" },
    }),
  );
  const result = dk(["status", "--root", dir], {});
  assert.deepEqual(JSON.parse(String(result.stdout)), [
    "--format",
    "json",
    ...["status", "--root", dir],
  ]);
});

const work = (report: any) =>
  report.sessions.map(({ action, created, name, state }: any) => [name, state, action, created]);
const CLAUDE = ["--harness", "claude"];
const CODEX = ["--harness", "codex"];

test("start creates the first session of each crew, and repeating it changes nothing", async (t) => {
  for (const [harness, option] of [
    ["claude", "--session-id"],
    ["codex", "resume"],
    ["mistral", "--session-id"],
    ["pi", "--session-id"],
  ]) {
    const { ck, clients, launches, root, run, sent, state } = workspace(t, (dir) => [
      crew("ada/tech", { cwd: join(dir, "ada") }),
      crew("ops", { cwd: dir }),
    ]);
    // eslint-disable-next-line no-await-in-loop
    const first = await run(start, "--harness", harness!);
    assert.equal(first.code, 0, JSON.stringify(first.report.problems));
    assert.deepEqual(work(first.report), [
      ["ada-tech", "live", "launch-requested", harness !== "codex"],
      ["ops", "live", "launch-requested", harness !== "codex"],
    ]);
    const launched = clients.map(({ pane, process }) => [pane.window, process.cwd]);
    assert.deepEqual(launched, [
      ["ada-tech", join(root, "ada")],
      ["ops", root],
    ]);
    for (const [index, { process }] of clients.entries()) {
      const [member] = state.crews[index]!.sessions;
      if (harness !== "pi") {
        assert.equal(member!.conversation, process.conversation);
      }
      assert.equal(member!.harness, harness);
      assert.ok(launches()[index]!.at(-1)!.includes(`'${option}'`));
    }
    assert.equal(sent.length, 2);
    const joins = callsOf(ck, "crew join").length;
    // eslint-disable-next-line no-await-in-loop
    const again = await run(start, "--harness", harness!);
    assert.equal(again.code, 0);
    assert.deepEqual(work(again.report), [
      ["ada-tech", "live", "preserved", false],
      ["ops", "live", "preserved", false],
    ]);
    assert.deepEqual([launches().length, sent.length], [2, 2]);
    assert.equal(callsOf(ck, "crew join").length, joins, "a running session does not start again");
  }
});

test("start resumes the harness's sessions, adds up to --count and leaves other harnesses alone", async (t) => {
  const { client, clients, launches, run, state } = workspace(t, (dir) => [
    crew(
      "ada/tech",
      { cwd: join(dir, "ada") },
      { harness: "claude", conversation: id(1) },
      { harness: "codex", conversation: id(2) },
    ),
    crew("ops", { cwd: dir }),
  ]);
  const { code, report } = await run(start, "ada/tech", ...CLAUDE, "--count", "3");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(work(report), [
    ["ada-tech", "live", "launch-requested", false],
    ["ada-tech-3", "live", "launch-requested", true],
    ["ada-tech-4", "live", "launch-requested", true],
  ]);
  assert.ok(
    launches()[0]!
      .at(-1)!
      .includes(`'--resume' '${id(1)}'`),
  );
  assert.deepEqual(state.crews[1]!.sessions, []);
  // A second harness joins the same crew in the same checkout, beside the running sessions.
  const codex = await run(start, "ada/tech", ...CODEX);
  assert.equal(codex.code, 0, JSON.stringify(codex.report.problems));
  assert.deepEqual(work(codex.report), [["ada-tech-2", "live", "launch-requested", false]]);
  assert.equal(clients.length, 4);
  assert.equal(new Set(clients.map(({ process }) => process.cwd)).size, 1);
  // Only the session that ended starts again.
  client("ada-tech-3").exit();
  const again = await run(start, "ada/tech", ...CLAUDE);
  assert.deepEqual(
    again.report.sessions.map(({ action }: any) => action),
    ["preserved", "launch-requested", "preserved"],
  );
});

test("a session that cannot be created is a problem of its crew only", async (t) => {
  const { clients, ports, run, state } = workspace(t, (dir) => [
    crew("ada/art", { cwd: join(dir, "ada") }),
    crew("ada/tech", { cwd: join(dir, "ada") }),
  ]);
  let calls = 0;
  ports.codexThreadStart = async (socket, cwd, name) => {
    assert.deepEqual([socket, cwd], [SOCKET, state.crews[0]!.cwd]);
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
  assert.deepEqual(state.crews[0]!.sessions, []);
  assert.deepEqual(
    clients.map(({ process }) => process.conversation),
    [id(7)],
  );
  state.codexControlSocket = null;
  const { report: without } = await run(start, "ada/art", ...CODEX);
  assert.match(without.problems[0].message, /no Codex control socket/);
});

test("a session that Coordination Kit cannot vouch for is blocked, and the others start", async (t) => {
  const { ck, clients, run, state } = workspace(t, (dir) => [
    crew("ada", { cwd: dir }, { conversation: id(1) }, { conversation: id(2) }),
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
  assert.match(report.problems[0].message, /Run coordination-kit crew leave ada, then start/);
  assert.equal(clients.length, 1);
  assert.equal(callsOf(ck, "crew check").length, 1, "one crew check for all");
});

test("a launch joins the crew first, and tells the session its place, items and losses", async (t) => {
  const { ck, ports, root, run, sent, state } = workspace(t, (dir) => [
    crew(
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
  const { ck: kit, tmux } = ports;
  ports.ck = (dir, args, env) => {
    order.push(args.slice(0, 2).join(" "));
    return kit!(dir, args, env);
  };
  ports.tmux = (args) => {
    if (["new-session", "new-window"].includes(args[0]!)) {
      order.push("launch");
    }
    return tmux!(args);
  };
  assert.equal((await run(start, ...CLAUDE)).code, 0);
  assert.deepEqual(
    order.filter((entry) => ["crew join", "launch"].includes(entry)),
    ["crew join", "launch", "crew join", "launch"],
  );
  assert.deepEqual(callsOf(ck, "crew join")[1], [
    "crew",
    "join",
    "ada",
    ...["--harness", "claude", "--conversation", id(2)],
  ]);
  const [lead, second] = sent.map((args) =>
    readFileSync(args[args.indexOf("--body-file") + 1]!, "utf8"),
  );
  assert.deepEqual(
    sent.map((args) => args[args.indexOf("--session") + 1]),
    ["ada", "ada-2"],
  );
  assert.match(lead!, /\nSession ada of crew ada, on claude\.\nYou lead the crew: /);
  assert.match(lead!, /\nYour work items: ada:ada-0001\.\n/);
  assert.match(second!, /\nada leads the crew, /);
  assert.match(
    second!,
    /\nYour work items: none\.\nTaken by other sessions .*: ada:ada-0002 \(ada\)/,
  );
  assert.ok(second!.includes(`--root '${root}' help`));
});

test("only a start of the whole workspace manages the runner, and each one resumes wakes", async (t) => {
  const { ports, root, run, state } = workspace(
    t,
    (dir) => [
      crew("sample", { cwd: dir }, { conversation: id(1) }),
      crew("other", { cwd: join(dir, "other") }, { conversation: id(2) }),
    ],
    { delivery: { managed: true, notify: ["sample"] } },
  );
  state.paused = true;
  const native = runnerPorts([stopped, receipt, running, running]);
  Object.assign(ports, { dk: native.dk, env: { ...ports.env, ...native.env } });
  const scoped = await run(start, "sample", ...CODEX);
  assert.equal(scoped.code, 0, JSON.stringify(scoped.report.problems));
  assert.equal(scoped.report.runner, null);
  assert.deepEqual(scoped.report.wakes, { paused: false, resumed: true });
  assert.equal(state.paused, false);
  const named = await run(start, "--session", "sample");
  assert.equal(named.code, 0, JSON.stringify(named.report.problems));
  assert.deepEqual([named.report.sessions.length, named.report.runner], [1, null]);
  assert.equal(native.calls.length, 0);
  state.paused = true;
  const whole = await run(start, ...CODEX);
  assert.equal(whole.code, 0, JSON.stringify(whole.report.problems));
  assert.deepEqual(whole.report.runner, { pid: 5151, action: "started" });
  assert.deepEqual(whole.report.wakes, { paused: false, resumed: true });
  assert.equal(state.paused, false);
  assert.deepEqual(native.calls[1]!.args, [
    ...["runner", "start", "--root", root, "--notify", "sample"],
  ]);
  for (const { env } of native.calls) {
    assert.deepEqual([env?.SSH_AUTH_SOCK, env?.CODEX_THREAD_ID], [undefined, undefined]);
  }
});

test("wakes stay paused when a session is blocked or ends during start", async (t) => {
  const { client, ports, run, state } = workspace(
    t,
    (dir) => [crew("ada", { cwd: dir }, { conversation: id(1) })],
    { delivery: { managed: true } },
  );
  state.paused = true;
  ports.dk = () => {
    client("ada").exit();
    return { status: 0, stdout: JSON.stringify(running) };
  };
  const { code, report } = await run(start, ...CODEX);
  assert.equal(code, 1);
  assert.deepEqual(codes(report), ["wakes-not-resumed"]);
  assert.equal(state.paused, true);
  state.failures = { ada: "codex-socket-unavailable" };
  assert.deepEqual((await run(start, ...CODEX)).report.wakes, { paused: true, resumed: false });
});

test("start refuses a managed runner without Delivery Kit and keeps the wakes paused", async (t) => {
  const { ports, run, state } = workspace(
    t,
    (dir) => [crew("ada", { cwd: dir }, { harness: "claude", conversation: id(1) })],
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
  assert.deepEqual(codes(report), ["runner-blocked"]);
  assert.equal(state.paused, true);
});

test("start rejects invalid settings, crews and notify addresses before it changes anything", async (t) => {
  const { ck, root, run, tmuxCalls } = workspace(t, (dir) => [crew("ada", { cwd: dir })]);
  const configure = (value: unknown) =>
    writeFileSync(join(root, "workspace-kit.json"), JSON.stringify(value));
  await assert.rejects(run(start, "nobody", ...CLAUDE), /no crew or app nobody/);
  configure({ schema: 3 });
  await assert.rejects(run(start, ...CLAUDE), /schema must be 6/);
  configure({ schema: 6, delivery: { notify: ["nobody"] } });
  await assert.rejects(run(start, ...CLAUDE), /\.json\/delivery\/notify: no crew or app nobody/);
  assert.deepEqual(tmuxCalls, []);
  assert.deepEqual(callsOf(ck, "crew join"), []);
});

test("start names each Codex thread it launches or keeps, and a failure only adds a problem", async (t) => {
  const { ports, run } = workspace(t, (dir) => [
    crew("ada", { cwd: dir }, { conversation: id(1) }, { conversation: id(2) }),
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
    [SOCKET, id(2), "ada-2"],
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
    subject: "ada",
  });
  assert.equal(failed.report.sessions[0].state, "live");
});

test("an occupied title hook reports a problem and keeps the live frontend", async (t) => {
  const { client, ports, run } = workspace(t, (dir) => [
    crew("ada", { cwd: dir }, { conversation: id(1) }, { conversation: id(2) }),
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
    [["codex-pane-hook-failed", "ada"]],
  );
  assert.ok(client("ada").running && client("ada-2").running);
});

test("a launch that is refused or cannot be verified is blocked and not instructed", async (t) => {
  const { launches, onLaunch, root, run, sent, state } = workspace(t, (dir) => [
    crew("ada", { cwd: join(dir, "ada") }, { conversation: id(1) }),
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
  assert.equal(report.sessions[0].orientation.state, "not-sent");
  // Vibe needs the evidence of its hook.
  state.crews[0]!.sessions[0]!.harness = "mistral";
  onLaunch(() => (state.crews[0]!.sessions[0]!.frontend = null));
  const vibe = await run(start, "--harness", "mistral");
  assert.match(vibe.report.problems[0].message, /Vibe native session identity is unverified/);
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
  const { client, launches, onLaunch, ports, root, run, sent, state } = workspace(t, (dir) => [
    crew("ada", { cwd: dir }),
  ]);
  // Pi loads the extension, which proves the session, only after the answer.
  let asked = root;
  onLaunch((launched) => {
    const [member] = state.crews[0]!.sessions;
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
  const refused = await run(start, ...PI);
  assert.deepEqual(codes(refused.report), ["directory-not-trusted"]);
  assert.match(refused.report.problems[0].message, /Ask the user whether to trust .* --trust /);
  assert.deepEqual([client("ada").received, sent.length], [[], 0]);

  // The next start goes on at the question that the first one left.
  const agreed = await run(start, ...PI, "--trust", root);
  assert.equal(agreed.code, 0, JSON.stringify(agreed.report.problems));
  assert.deepEqual(client("ada").received, ["Enter"]);
  assert.deepEqual([launches().length, sent.length], [1, 1]);

  // A question about another directory is the user's.
  client("ada").exit();
  asked = join(root, "elsewhere");
  const other = await run(start, ...PI, "--trust", root);
  assert.match(other.report.problems[0].message, /Directory-trust prompt is waiting for the user/);
  assert.deepEqual(client("ada").received, []);

  // The answer at the terminal starts the session at once.
  client("ada").exit();
  asked = root;
  ports.ask = async () => "y";
  assert.equal((await run(start, ...PI)).code, 0);
});

test("a frontend that shows only after a moment is still verified and instructed", async (t) => {
  const { clock, onLaunch, run, sent } = workspace(t, (dir) => [
    crew("ada", { cwd: dir }, { conversation: id(1) }),
  ]);
  onLaunch((client) => {
    client.pane.frontends = [];
    clock.at(clock.now() + 1000, () => (client.pane.frontends = [client.process]));
  });
  const { code, report } = await run(start, ...CODEX);
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.equal(sent.length, 1);
});

test("a start that is cut off leaves nothing that blocks the next one", async (t) => {
  const { client, clients, launches, root, run, sent, state } = workspace(t, (dir) => [
    crew(
      "ada",
      { cwd: dir },
      { harness: "claude", conversation: id(1) },
      { harness: "claude", conversation: id(2) },
      { harness: "claude", conversation: id(3) },
    ),
  ]);
  assert.equal((await run(start, ...CLAUDE)).code, 0);
  const files = join(root, ".workspace-kit/session-frontends");
  // The computer stopped: every process is gone, and a pane had no markers yet.
  clients.forEach((found) => found.exit());
  Object.assign(client("ada").pane, { name: "", harness: "", conversation: "", marker: "" });
  clients.splice(clients.indexOf(client("ada-3")), 1);
  // Files that a command was writing, among them those of a process with this PID.
  writeFileSync(join(files, `${id(1)}.mcp.json.${process.pid}.tmp`), "{");
  writeFileSync(join(files, `${id(1)}.mcp.json`), "{");
  const instructions = join(root, ".workspace-kit/session-instructions");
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
  const bodies = sent.map((args) => readFileSync(args[args.indexOf("--body-file") + 1]!, "utf8"));
  assert.match(bodies[0]!, /Your work items: ada:ada-0001/);
  // The instructions that the earlier start cut short are whole again.
  assert.match(bodies[2]!, /\n- Kit versions: [^]*\nEnd of the startup instructions\.\n$/);
  const status = (await run(sessions, "status", "--session", "ada-2")).report;
  assert.equal(status.sessions[0].regroup, undefined);
});

test("a live session that is owed its instructions gets them from the next start", async (t) => {
  const { launches, root, run, sent } = workspace(t, (dir) => [
    crew("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }, { conversation: id(2) }),
  ]);
  assert.equal((await run(start, ...CLAUDE)).code, 0);
  assert.equal((await run(start, ...CODEX)).code, 0);
  const stateDir = join(root, ".workspace-kit");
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
    for (const action of [index ? "preserved" : "continued", "preserved"]) {
      // eslint-disable-next-line no-await-in-loop
      const { code, report } = await run(start, ...harness);
      assert.equal(code, 0, JSON.stringify(report.problems));
      assert.equal(report.sessions[0].action, action);
      assert.equal(sent.length, 1);
    }
    const body = readFileSync(sent[0]![sent[0]!.indexOf("--body-file") + 1]!, "utf8");
    assert.match(body, /ada:ada-0001/, "the losses that the first start read are kept");
  }
  assert.equal(launches().length, 2);
});

test("a live Claude session that waits at an unknown dialog blocks start and status", async (t) => {
  const { client, run } = workspace(t, (dir) => [
    crew("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
  ]);
  assert.equal((await run(start, ...CLAUDE)).code, 0);
  client("ada").dialog =
    "Trust this folder?\n/w\nThis folder configures hooks\n❯ No, exit\n  Yes, I trust this folder";
  const again = await run(start, ...CLAUDE);
  assert.equal(again.code, 1);
  assert.match(again.report.problems[0].message, /Directory-trust prompt is waiting for the user/);
  const { report } = await run(sessions, "status", "--session", "ada");
  assert.equal(report.sessions[0].state, "blocked");
  const none = await run(sessions, "status", "--harness", "mistral");
  assert.deepEqual([none.report.sessions, none.report.crewCheck], [[], null]);
});

test("a Claude session that asks the user a question is live and no problem", async (t) => {
  const { client, run } = workspace(t, (dir) => [
    crew("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
  ]);
  assert.equal((await run(start, ...CLAUDE)).code, 0);
  const review = QUESTION_DIALOG.replace("Ask · Colour", "Ask  Fruits   Size   Submit")
    .replace("1. Red", "1. Submit answers")
    .replace("navigate ·", "navigate · ←/→ to switch ·");
  for (const dialog of [QUESTION_DIALOG, review]) {
    client("ada").dialog = dialog;
    // eslint-disable-next-line no-await-in-loop
    const { report } = await run(sessions, "status", "--session", "ada");
    assert.ok(!codes(report).includes("session-blocked"));
    assert.deepEqual([report.sessions[0].state, report.sessions[0].waitsForAnswer], ["live", true]);
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await run(start, ...CLAUDE)).code, 0);
  }
  // A question that the conversation quotes does not hide another dialog below it.
  client("ada").dialog =
    `${QUESTION_DIALOG}\n  Allow this command?\n  ❯ 1. Yes\n    2. No\n  Esc to cancel`;
  const { report } = await run(sessions, "status", "--session", "ada");
  assert.equal(report.sessions[0].state, "blocked");
  assert.match(report.problems[0].message, /unrecognized prompt/);
});

test("no launch inherits the identity of the session that started the tmux server", async (t) => {
  const { launches, run } = workspace(t, (dir) => [crew("ada", { cwd: dir })]);
  for (const harness of [CLAUDE, CODEX]) {
    // eslint-disable-next-line no-await-in-loop
    await run(start, ...harness);
    for (const name of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"]) {
      assert.ok(launches().at(-1)!.at(-1)!.includes(`'-u' '${name}'`), name);
    }
  }
});

test("start, stop and regroup wait for a command that holds the lifecycle lock", async (t) => {
  const { ports, root, run } = workspace(t, (dir) => [crew("ada", { cwd: dir })]);
  const lock = join(root, ".workspace-kit/workspace-lifecycle.lock");
  const released = join(root, "released");
  mkdirSync(join(root, ".workspace-kit"), { recursive: true });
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
      ...[lock, "sh", "-c", 'echo held; sleep 1; touch "$1"', "sh", released],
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

test("Codex launches only where it trusts both directories or the user agrees", async (t) => {
  const { clients, ports, root, run, state } = workspace(t, (dir) => [
    // One crew needs a new conversation, and the other resumes one.
    crew("ada", { cwd: join(dir, "ada"), codexNativeCwd: dir }),
    crew("eve", { cwd: join(dir, "eve"), codexNativeCwd: dir }, { conversation: id(1) }),
    crew("ops", { cwd: join(dir, "ops") }),
  ]);
  const [ada, eve, ops] = [join(root, "ada"), join(root, "eve"), join(root, "ops")];
  const trusted = new Set([ops]);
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
    `run workspace-kit start --harness codex --root '${root}'`,
    ...[root, ada, eve].map((path) => `--trust '${path}'`),
  ].join(" ");
  const first = await run(start, ...CODEX);
  assert.deepEqual(codes(first.report), ["directory-not-trusted", "directory-not-trusted"]);
  for (const { message } of first.report.problems) {
    assert.ok(message.endsWith(command), message);
  }
  assert.deepEqual([created, granted], [[ops], []]);
  assert.deepEqual(
    clients.map(({ process }) => process.cwd),
    [ops],
    "only the trusted crew starts",
  );
  // The checkout needs its own agreement, and nothing is recorded without all of them.
  const partial = await run(start, "ada", ...CODEX, "--trust", root);
  assert.deepEqual(codes(partial.report), ["directory-not-trusted"]);
  assert.ok(partial.report.problems[0].message.includes(`does not trust ${ada}. Ask the user`));
  assert.deepEqual([created, granted, clients.length], [[ops], [], 1]);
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
  assert.deepEqual(granted, [root, ada, eve]);
  assert.deepEqual(created, [ops, root]);
  assert.equal(clients.length, 3);
  // A running session needs no trust, and a grant that Codex does not keep starts nothing.
  ports.codexTrust = async () => false;
  assert.equal((await run(start, "eve", ...CODEX)).code, 0);
  clients.find(({ pane }) => pane.window === "eve")!.exit();
  const lost = await run(start, "eve", ...CODEX);
  assert.match(lost.report.problems[0].message, /did not record that it trusts/);
  ports.codexTrust = async () => {
    throw new Error("no answer");
  };
  assert.match((await run(start, "eve", ...CODEX)).report.problems[0].message, /no answer/);
  assert.equal(clients.filter(({ running: runs }) => runs).length, 2);
  assert.equal(state.crews[0]!.sessions.length, 1);
});

test("a Codex start needs the app server first, and one that does not start creates nothing", async (t) => {
  const { clients, ports, run, state } = workspace(t, (dir) => [crew("ada", { cwd: dir })]);
  ports.codexServerStart = () => {
    throw new Error("The Codex app server did not start: no binary");
  };
  await assert.rejects(run(start, "ada", ...CODEX), /app server did not start: no binary$/);
  assert.deepEqual([clients.length, state.crews[0]!.sessions.length], [0, 0]);
  let started = false;
  ports.codexServerStart = () => {
    started = true;
  };
  ports.codexTrust = async () => {
    assert.ok(started);
    return true;
  };
  assert.equal((await run(start, "ada", ...CODEX)).code, 0);
  assert.equal(clients.length, 1);
});

test("sessions renamed while they were stopped start in their panes, under their new names", async (t) => {
  const { client, clients, launches, ports, run, state } = workspace(t, (dir) => [
    crew("ada", { cwd: dir }, { conversation: id(1) }),
    crew("ops", { cwd: dir }, { harness: "claude", conversation: id(2) }),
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
  const panes = clients.map(({ pane }) => pane.pane);
  clients.forEach((found) => found.exit());
  const { cwd } = state.crews[0]!;
  state.crews = [
    crew("eve", { cwd }, { conversation: id(1) }),
    crew("eve/ops", { cwd }, { harness: "claude", conversation: id(2) }),
  ];
  const stopping = await run(stop, "--all");
  assert.equal(stopping.code, 0, JSON.stringify(stopping.report.problems));
  assert.ok(stopping.report.sessions.every(({ action }: any) => action === "already-stopped"));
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
    clients.map(({ pane }) => [pane.pane, pane.window, pane.name]),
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
  assert.ok(relaunched[1]!.at(-1)!.includes("'--name' 'eve-ops'"));
  // The dead pane of another conversation stays.
  client("eve").exit();
  Object.assign(client("eve").pane, { window: "other", conversation: id(9) });
  assert.match((await run(start, "eve", ...CODEX)).report.problems[0].message, /does not belong/);
});

test("a blocked session without a reason still gets one in its problem", () => {
  const [found] = blockedProblems([{ name: "app", state: "blocked" }], null);
  assert.equal(found!.message, "The session could not be verified. Inspect its pane");
});

test("a wake server configuration that cannot be written blocks only its session, before the join", async (t) => {
  const { ck, root, run } = workspace(t, (dir) => [
    crew("ada", { cwd: join(dir, "ada") }, { harness: "claude", conversation: id(1) }),
    crew("ops", { cwd: dir }, { harness: "claude", conversation: id(2) }),
  ]);
  mkdirSync(join(root, `.workspace-kit/session-frontends/${id(1)}.mcp.json`), { recursive: true });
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
    callsOf(ck, "crew join").map((args) => args.includes(id(1))),
    [false],
  );
});
