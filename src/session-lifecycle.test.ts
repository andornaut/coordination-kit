import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, vi } from "vitest";

import { main } from "./cli.ts";
import { queueOrientation } from "./session-instructions.ts";
import { inspectPanes, processes } from "./session-observation.ts";
import { marker } from "./session-plan.ts";
import {
  launchSession,
  lockFailure,
  resumeLock,
  runSessionCommand,
  wakeServer,
} from "./sessions.ts";
import { runStart } from "./start.ts";
import { command } from "./testing/command.ts";
import { crew } from "./testing/coordination-kit.ts";
import { codes, id, SOCKET, workspace } from "./testing/workspace.ts";
import type { CkPort, Ports, ProcessInfo, Session } from "./types.ts";

const sessions = command(runSessionCommand);
const start = command(runStart, "start");
const frontend: ProcessInfo = {
  pid: 42,
  ppid: 41,
  harness: "codex",
  conversation: id(1),
  remoteRequested: true,
  mode: "auto",
  cwd: "/repo",
};
const session = (): Session => ({
  name: "ada",
  crew: "ada",
  lead: true,
  harness: "codex",
  mode: "auto",
  state: "missing",
  conversation: id(1),
  cwd: "/repo",
  tmuxSession: "codex-fixture",
  marker: "fixture-marker",
});

/** The crew ada with a Codex and a Claude session in one checkout, and ops without any. */
const crews = (root: string) => [
  crew(
    "ada/tech",
    { cwd: join(root, "ada") },
    { conversation: id(1) },
    { harness: "claude", conversation: id(2) },
  ),
  crew("ops", { cwd: root }),
];
const CODEX = ["--harness", "codex"];
const RUNNER = { status: "not running", runnerLockHeld: false, loopLockHeld: false };
const dk = () => ({
  status: 0,
  stdout: JSON.stringify({ schema: 1, runner: RUNNER, apps: [] }),
});

test("status reports the sessions with the crew check, wakes and counts of their crews", async (t) => {
  const { ck, ports, run, state } = workspace(t, crews);
  ports.dk = dk;
  await run(start, "ada/tech", ...CODEX);
  ck.calls.length = 0;
  const { code, report } = await run(sessions, "status", "ada-tech");
  assert.equal(code, 0);
  assert.equal(report.schema, 3);
  assert.equal(report.complete, true);
  assert.deepEqual([report.problems, report.warnings], [[], []]);
  assert.equal(report.codexControlSocket, SOCKET);
  assert.deepEqual(report.wakes, { paused: false });
  assert.deepEqual(report.coordination, {
    status: "available",
    crews: { "ada/tech": { pendingQuestions: 0, unread: 0 } },
  });
  assert.deepEqual(
    report.crewCheck.sessions.map(({ name }: any) => name),
    ["ada-tech", "ada-tech-2"],
  );
  assert.deepEqual(
    ck.calls.map(({ args }) => args.join(" ")),
    ["crew list", "crew check ada/tech", "status --format json"],
  );
  const [found] = report.sessions;
  assert.deepEqual(
    [found.name, found.crew, found.lead, found.state, found.group.state],
    ["ada-tech", "ada/tech", true, "live", "verified"],
  );
  for (const field of ["missingMarkers", "remoteRequested", "requestedMode", "frontendPid"]) {
    assert.equal(field in found, false, field);
  }
  // Without a selection it reports every session, and also the crews without one.
  state.failures = { "ada-tech": "conversation-missing" };
  const every = (await run(sessions, "status")).report;
  assert.deepEqual(
    every.sessions.map(({ name, state: at }: any) => [name, at]),
    [
      ["ada-tech", "live"],
      ["ada-tech-2", "missing"],
    ],
  );
  assert.deepEqual(Object.keys(every.coordination.crews), ["ada/tech", "ops"]);
  // The crew check's problems keep their own codes, and a check that fails a session is complete.
  assert.deepEqual(codes(every), ["conversation-missing"]);
  assert.equal(every.complete, true);
});

test("status is complete only when it read every source", async (t) => {
  const { ck, ports, run, state } = workspace(t, crews);
  const failCk =
    (command: string): CkPort =>
    (dir, args, env) =>
      args.slice(0, 2).join(" ") === command
        ? { status: 2, stdout: "", stderr: "fixture failure" }
        : ck(dir, args, env);
  const working = { ...ports, dk };
  for (const [expected, failing] of [
    [[], {}],
    [["crew-check-unavailable"], { ck: failCk("crew check") }],
    // One failed `coordination-kit status` loses both the wake pause and the store.
    [["wakes-unavailable", "coordination-unavailable"], { ck: failCk("status --format") }],
    [["delivery-unavailable"], { dk: () => ({ status: 1, stderr: "fixture failure" }) }],
    [
      ["tmux-unavailable"],
      {
        panes: () => {
          throw new Error("tmux inspection unavailable");
        },
      },
    ],
  ] as [string[], Partial<Ports>][]) {
    Object.assign(ports, working, failing);
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(sessions, "status", "ada-tech");
    assert.equal(code, 0);
    assert.deepEqual(codes(report), expected);
    assert.equal(report.complete, expected.length === 0, expected.join());
  }
  Object.assign(ports, working);
  // The store is absent when nothing is recorded yet, which is a complete read.
  state.coordination = { store: { status: "absent" } };
  assert.equal((await run(sessions, "status")).report.complete, true);
  state.coordination = { store: { status: "unavailable", reason: "store-unreadable" } };
  const { report } = await run(sessions, "status", "--crew", "ada/tech");
  assert.equal(report.complete, false);
  assert.deepEqual(report.coordination, {
    status: "unavailable",
    reason: "store unavailable: store-unreadable",
    crews: { "ada/tech": { pendingQuestions: null, unread: null } },
  });
});

test("status reports a frontend outside the configured mode or remote configuration", async (t) => {
  const { client, ports, run, tmuxCalls } = workspace(t, crews);
  ports.dk = dk;
  await run(start, ...CODEX);
  tmuxCalls.length = 0;
  const { process } = client("ada-tech");
  const problems = async (change: Partial<ProcessInfo>) => {
    Object.assign(process, { mode: "auto", remoteRequested: true }, change);
    const { report } = await run(sessions, "status", "ada-tech");
    assert.equal(report.sessions[0].state, "live");
    return codes(report);
  };
  assert.deepEqual(await problems({}), []);
  assert.deepEqual(await problems({ mode: "bypass" }), ["mode-mismatch"]);
  assert.deepEqual(await problems({ mode: null }), ["mode-mismatch"]);
  assert.deepEqual(await problems({ remoteRequested: false }), ["remote-configuration-mismatch"]);
  assert.deepEqual(tmuxCalls, [], "status leaves tmux alone");
});

test("the wake server configuration never follows a link", (t) => {
  const { root } = workspace(t, crews);
  const stateDir = join(root, ".workspace-kit");
  mkdirSync(join(stateDir, "session-frontends"), { recursive: true });
  const original = join(root, "original.json");
  writeFileSync(original, "private fixture");
  symlinkSync(original, join(stateDir, `session-frontends/${id(2)}.mcp.json`));
  assert.throws(
    () => wakeServer({ root, stateDir }, true, { harness: "claude", conversation: id(2) }),
    /not an owned regular file/,
  );
  assert.equal(readFileSync(original, "utf8"), "private fixture");
});

test("resume lock excludes concurrent helpers across an await and releases on descriptor close", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "sessions-lock-"));
  t.onTestFinished(() => rmSync(root, { recursive: true }));
  const path = join(root, "lock");
  await resumeLock(path, async () => {
    await Promise.resolve();
    await assert.rejects(
      () => resumeLock(path, () => assert.fail("duplicate lock")),
      /Resume lock unavailable: another Workspace Kit command holds/,
    );
  });
  assert.equal(await resumeLock(path, () => "released"), "released");
});

test("a lock failure tells contention from a missing or failing flock", () => {
  const failure = (fields: object) =>
    lockFailure("/state/lock", Object.assign(new Error("Command failed: flock"), fields)).message;
  assert.match(failure({ status: 1 }), /^Resume lock unavailable: another Workspace Kit command/);
  assert.equal(
    failure({ code: "ENOENT" }),
    "Resume lock failed: flock is not installed or not on PATH",
  );
  assert.equal(
    failure({ status: 64, stderr: Buffer.from("flock: bad descriptor\n") }),
    "Resume lock failed: flock could not lock /state/lock: flock: bad descriptor",
  );
});

test("a new window takes its alphabetical place and existing windows stay put", () => {
  const launchInto = (windows: string) => {
    const calls: string[][] = [];
    launchSession(
      { ...session(), name: "coordinator" },
      "/managed/socket",
      (args) => {
        calls.push(args);
        if (args[0] === "list-sessions") {
          return "codex-fixture";
        }
        if (args[0] === "list-windows") {
          assert.deepEqual(args.slice(1, 3), ["-t", "codex-fixture"]);
          return windows;
        }
        return args[0] === "new-window" ? "%9" : "";
      },
      "/fixture",
    );
    const created = calls.find((args) => args[0] === "new-window") as string[];
    assert.equal(
      calls.some((args) => ["swap-window", "move-window", "respawn-pane"].includes(args[0] ?? "")),
      false,
    );
    return created.slice(created.indexOf("-F") + 2, created.indexOf("-n"));
  };
  // Before the first window, in index order, whose name sorts after it.
  assert.deepEqual(launchInto("@1\tarchie\n@4\tscratch\n@2\tbravo\n"), ["-b", "-t", "@4"]);
  assert.deepEqual(launchInto("@1\tdelta\n@2\tzulu"), ["-b", "-t", "@1"]);
  // After the last window when every name sorts before it.
  assert.deepEqual(launchInto("@1\talpha\n@3\tbravo"), ["-a", "-t", "@3"]);
  assert.deepEqual(launchInto(""), ["-t", "codex-fixture:"]);
});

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
      "%1\tcodex-fixture\tcoordinator\t0\t40\t\t\t\tcodex\t\tfixture-title\n" +
      "%2\tcodex-fixture\tshell\t0\t50\t\t\t\tbash\t\tfixture-shell"
    );
  });
  assert.deepEqual(panes[0]!.frontends, [frontend]);
  assert.deepEqual(
    panes.map((p) => p.shell),
    [false, true],
  );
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

test("dead resume uses new quoted command and exact markers, never kill or send-keys", () => {
  const calls: any[] = [];
  const current: Session = {
    ...session(),
    state: "dead",
    pane: "%1",
    cwd: "/repo/it's here",
  };
  launchSession(
    current,
    "/managed/socket",
    (args) => {
      calls.push(args);
      return "";
    },
    "/fixture",
  );
  assert.deepEqual(calls[0].slice(0, 5), ["respawn-pane", "-t", "%1", "-c", current.cwd]);
  assert.match(calls[0][5], /CODEX_CONTROL_SOCKET=/);
  assert.match(calls[0][5], /^tmux set-option -p -t "\$TMUX_PANE" remain-on-exit on && exec /);
  assert.equal(
    calls.some((args) => args[0] === "kill-pane" || args[0] === "send-keys"),
    false,
  );
});

test("a missing session joins its existing tmux session", () => {
  const calls: any[] = [];
  const result = launchSession(
    session(),
    "/managed/socket",
    (args) => {
      calls.push(args);
      return args[0] === "list-sessions" ? "codex-fixture" : args[0] === "new-window" ? "%2" : "";
    },
    "/fixture",
  );
  assert.equal(result.action, "launch-requested");
  const created = calls.find((args) => args[0] === "new-window");
  assert.equal(created.includes("codex-fixture:"), true);
  assert.equal(created[created.indexOf("-n") + 1], "ada");
});

test("instructions state the facts, each kit's command, and the app and crew instructions", async (t) => {
  const { launches, root, run, sent, state } = workspace(t, crews);
  const documents = join(root, "docs/crews");
  mkdirSync(documents, { recursive: true });
  const app = "# Ada\n\nShare each fixture report.\n";
  const own = "# Tech\n\nReview each fixture release.\n";
  writeFileSync(join(documents, "ada.md"), app);
  writeFileSync(join(documents, "tech.md"), own);
  state.appInstructions = { ada: join(documents, "ada.md") };
  state.crews[0]!.instructions = join(documents, "tech.md");
  state.crews[0]!.codexNativeCwd = root;
  const { code, report } = await run(sessions, "instructions", "--crew", "ada/tech");
  assert.equal(code, 0);
  assert.equal(report.schema, 4);
  assert.deepEqual([launches(), sent], [[], []]);
  const [codex, claude] = report.sessions.map(({ instructions }: Session) =>
    readFileSync(instructions!.path, "utf8"),
  );
  const kit = join(root, "node_modules/@andornaut/coordination-kit/dist/cli.js");
  const shared = [
    "Your work items: none.",
    "",
    "Kit versions: Coordination Kit 29.0.0.",
    `Coordination Kit, messages, questions and work items: node '${kit}' --root '${root}' help`,
    "Each command prints the next one.",
    "",
    `## App instructions: ${join(documents, "ada.md")}`,
    "",
    `Relative links in this section start from ${documents}.`,
    "",
    app,
    `## Crew instructions: ${join(documents, "tech.md")}`,
    "",
    `Relative links in this section start from ${documents}.`,
    "",
    own,
  ];
  assert.equal(
    codex,
    [
      `Session ada-tech of crew ada/tech, on codex.`,
      "You lead the crew: its messages come to you, unless they name another session or its item.",
      `Working directory: ${root}/ada`,
      `The conversation's own directory is ${root}, which only groups it.`,
      ...shared,
    ].join("\n"),
  );
  assert.equal(
    claude,
    [
      `Session ada-tech-2 of crew ada/tech, on claude.`,
      "ada-tech leads the crew, and the crew's messages go there.",
      `Working directory: ${root}/ada`,
      ...shared,
    ].join("\n"),
  );
});

test("a session gets its instructions whole once, and then only what changed", async (t) => {
  const { root, run, sent, state } = workspace(t, (dir) => [
    crew("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
  ]);
  const body = () => {
    const args = sent.at(-1)!;
    return readFileSync(args[args.indexOf("--body-file") + 1]!, "utf8");
  };
  const key = () => sent.at(-1)![sent.at(-1)!.indexOf("--key") + 1];
  const file = join(root, "ada.md");
  writeFileSync(file, "Share each report.\n");
  state.appInstructions = { ada: file };
  assert.equal((await run(start, "--harness", "claude")).code, 0);
  const whole = body();
  assert.match(whole, /^Workspace Kit started or resumed this session\. These are your startup/);
  assert.match(whole, /\nSession ada of crew ada[^]*Share each report\./);
  const first = key();

  await run(sessions, "instructions", "--send", "ada");
  assert.deepEqual([key(), body()], [first, whole], "an unchanged text is the same message");

  state.work = { ada: { items: ["ada:ada-0001"], lost: [] } };
  await run(sessions, "instructions", "--send", "ada");
  const changed = body();
  assert.match(
    changed,
    /^Sent on request to a running session\. It was not restarted\. .* changed since/,
  );
  assert.match(
    changed,
    /\n\nNow:\n- Your work items: ada:ada-0001\.\n\nBefore:\n- Your work items: none\.\n\nEnd of/,
  );

  writeFileSync(file, "Share no report.\n");
  await run(sessions, "instructions", "--send", "ada");
  assert.match(body(), /\n## App instructions: [^]*Share no report\./);
  assert.doesNotMatch(body(), /work items/);

  // A text that comes back is a new message.
  writeFileSync(file, "Share each report.\n");
  state.work = {};
  await run(sessions, "instructions", "--send", "ada");
  assert.notEqual(key(), first);
  assert.match(body(), /Now:\n- Your work items: none/);
});

test("orientation reuses its key and reports an ambiguous send with its cause", (t) => {
  const { ck, root, sent } = workspace(t, crews);
  const instructions = { hash: "instructions-hash", path: "/repo/instructions.md" };
  const ports: Ports = {
    env: { CODEX_THREAD_ID: id(1) },
    ck: (dir, args, env) => {
      assert.equal(env?.CODEX_THREAD_ID, undefined, "sends as the operator");
      return ck(dir, args, env);
    },
  };
  const first = queueOrientation(ports, root, session(), instructions);
  const second = queueOrientation(ports, root, session(), instructions);
  assert.equal(first.state, "sent");
  assert.equal(first.id, second.id);
  assert.deepEqual(sent[0], sent[1]);
  // Another session of the crew has its own message.
  const other = { ...session(), name: "ada-2", conversation: id(2) };
  assert.notEqual(queueOrientation(ports, root, other, instructions).id, first.id);
  const failing: Ports = { ck: () => ({ status: 1, stdout: "", stderr: "store locked" }) };
  assert.deepEqual(queueOrientation(failing, root, session(), instructions), {
    id: first.id,
    state: "unavailable",
    handling: "unverified",
    reason: "The store send outcome is unverified: coordination-kit msg send failed: store locked",
    nextAction:
      `Check coordination-kit msg show ${first.id} with the canonical coordinator root ` +
      "before any retry",
  });
});

test("instructions --send reaches only a session that is live as its settings say", async (t) => {
  const { client, ports, run, sent, state, tmuxCalls } = workspace(t, crews);
  const send = () => run(sessions, "instructions", "--send", "ada-tech");
  const missing = await send();
  assert.equal(missing.code, 1);
  assert.equal(missing.report.sessions[0].orientation.state, "not-sent");
  assert.match(missing.report.sessions[0].orientation.reason, /not live/);
  await run(start, ...CODEX);
  sent.length = 0;
  tmuxCalls.length = 0;
  const { process } = client("ada-tech");
  process.remoteRequested = false;
  const local = await send();
  assert.equal(local.code, 1);
  assert.deepEqual(codes(local.report), ["remote-configuration-mismatch"]);
  process.remoteRequested = true;
  process.conversation = id(9);
  assert.equal((await send()).report.sessions[0].orientation.state, "not-sent");
  process.conversation = id(1);
  assert.deepEqual(sent, []);
  assert.equal((await send()).code, 0);
  assert.equal(sent.length, 1);
  assert.ok(tmuxCalls.every(([name]) => name === "capture-pane"));
  // A failed send leaves the outcome unverified, which exits 1 like an unsent orientation.
  const { ck } = ports;
  ports.ck = (dir, args, env) =>
    args[0] === "msg" ? { status: 1, stderr: "store locked" } : ck!(dir, args, env);
  const failed = await send();
  assert.equal(failed.code, 1);
  assert.equal(failed.report.sessions[0].orientation.state, "unavailable");
  // The session's record changes after the command has read it.
  ports.ck = (dir, args, env) => {
    const reply = ck!(dir, args, env);
    state.crews[0]!.sessions[0]!.conversation = id(8);
    return reply;
  };
  const changed = await send();
  assert.match(changed.report.sessions[0].orientation.reason, /record .* changed; retry/);
  assert.equal(sent.length, 1);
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
  assert.match(await help("instructions", "-h"), /Usage: .* instructions NAME\.\.\.\|--crew C/);
  assert.match(output, /--send/);
  assert.match(
    await help("start", "--help"),
    /Usage: .* start \[CREW\.\.\.\] \[--harness HARNESS\]/,
  );
  assert.match(output, /--count N/);
  assert.doesNotMatch(output, /--all/);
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
  assert.deepEqual(processes(dir, null), [
    {
      pid: 42,
      ppid: 41,
      harness: "mistral",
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
    "mistral-fixture",
    "ada",
    "1",
    "209",
    "ada",
    "mistral",
    id(1),
    "tmux",
    marker("ada", "mistral", id(1)),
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
