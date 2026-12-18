import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { test, type TestContext } from "vitest";

import { parseCommand } from "./command-line.ts";
import { normaliseRoleList } from "./coordination-cli.ts";
import { cliCommand, installedMessaging } from "./installed-kits.ts";
import { operatorMessageId, queueOrientation } from "./session-brief.ts";
import { inspectPanes, processes, staleChannelProblems } from "./session-observation.ts";
import {
  launchSession,
  launchSessions,
  lockFailure,
  main,
  resumeLock,
  roleChannel,
} from "./sessions.ts";
import {
  coordinationKit,
  failingRoleCheck,
  type FixtureRole,
  type FixtureState,
  roleEntry,
  sendingKit,
} from "./testing/coordination-kit.ts";
import type { Pane, Ports, ProcessInfo, Session, SessionSettings } from "./types.ts";

// The launch that start runs for each selected role, with its sessions sent to ports.output.
const launch = async (ports: Ports, args: string[]) => {
  const sessions = await launchSessions(ports, parseCommand(["start", ...args]));
  ports.output?.(JSON.stringify({ sessions }));
};

const id = "12345678-1234-1234-1234-123456789abc";
const target = "abcdefab-1234-1234-1234-123456789abc";
// The coordinator checkout is DIR/repo and the reporting app is DIR/reporting.
const roleState = (
  dir = "/fixture",
): FixtureState & { revision: number; roles: FixtureRole[] } => ({
  revision: 14,
  codexControlSocket: "/run/codex/control.sock",
  roles: [
    roleEntry("coordinator", {
      conversations: { codex: id, claude: target },
      cwd: join(dir, "repo"),
    }),
    roleEntry("reporting/reviewer", {
      app: "reporting",
      role: "reviewer",
      harness: "claude",
      conversations: { claude: target, codex: id },
      cwd: join(dir, "reporting"),
    }),
  ],
});
const frontend: ProcessInfo = {
  pid: 42,
  ppid: 41,
  harness: "codex",
  id,
  remoteRequested: true,
  cwd: "/repo",
};
const pane: Pane = {
  pane: "%1",
  session: "codex-fixture",
  name: "coordinator",
  dead: false,
  role: "coordinator",
  harness: "codex",
  id,
  frontends: [frontend],
};
const settings: SessionSettings = {
  tmux: { namespace: "fixture" },
  claude: { remoteControl: true, remoteControlTitlePrefix: undefined },
};
const session = (): Session => ({
  role: "coordinator",
  harness: "codex",
  state: "missing",
  id,
  cwd: "/repo",
  name: "coordinator",
  tmuxSession: "codex-fixture",
  marker: "fixture-marker",
});

test("status reports Coordination Kit's role check and wakes beside the session facts", async (t) => {
  const { ck, root, state } = startupFixture(t);
  let report: any;
  const ports: Ports = {
    ck,
    processes: () => [],
    panes: () => [],
    dk: () => ({
      status: 0,
      stdout: JSON.stringify({ schema: 1, ok: true, apps: [], problems: [] }),
    }),
    output: (text) => (report = JSON.parse(text)),
  };
  assert.equal(await main(ports, ["status", "--root", root, "coordinator"]), 0);
  assert.equal(report.schema, 1);
  assert.equal(report.codexControlSocket, "/run/codex/control.sock");
  assert.deepEqual(report.wakes, { paused: false });
  assert.deepEqual(report.coordination, {
    status: "available",
    roles: { coordinator: { pendingQuestions: 0, activeHolds: 0, unread: 0 } },
  });
  assert.equal(report.delivery.runner.status, "unavailable");
  assert.match(report.delivery.runner.reason, /Delivery Kit status did not describe the runner/);
  assert.deepEqual(report.roleCheck, {
    passed: true,
    report: {
      ok: true,
      revision: state.revision,
      roles: [
        {
          address: "coordinator",
          harness: "codex",
          conversation: id,
          bound: true,
          exists: true,
          socket: true,
          ok: true,
          problem: null,
        },
      ],
    },
  });
  assert.deepEqual(report.problems, [
    "delivery-kit status unavailable: Delivery Kit status did not describe the runner",
  ]);
  assert.deepEqual(
    ck.calls.slice(-3).map(({ args }) => args.slice(0, 4)),
    [
      ["role", "check", "coordinator"],
      ["wake", "status"],
      ["status", "--format", "json", "--store-only"],
    ],
  );
  state.roles[0]!.conversations = { claude: target, codex: null };
  assert.equal(await main(ports, ["status", "--root", root, "coordinator"]), 0);
  assert.equal(report.roleCheck.passed, false);
  assert.equal(report.sessions[0].state, "unbound");
  assert.deepEqual(report.problems, [
    "coordination-kit role check reported failing roles: coordinator (unbound)",
    "delivery-kit status unavailable: Delivery Kit status did not describe the runner",
  ]);
  // An unreadable store leaves every count unknown rather than zero.
  state.coordination = { store: { status: "unavailable", reason: "store-unreadable" } };
  assert.equal(await main(ports, ["status", "--root", root, "coordinator"]), 0);
  assert.deepEqual(report.coordination, {
    status: "unavailable",
    reason: "store unavailable: store-unreadable",
    roles: { coordinator: { pendingQuestions: null, activeHolds: null, unread: null } },
  });
  assert.ok(
    report.problems.includes(
      "coordination-kit status unavailable: store unavailable: store-unreadable",
    ),
  );
});

test("Claude channel refuses a symlink config without changing its target", (t) => {
  const { root } = startupFixture(t);
  mkdirSync(join(root, "var/session-frontends"), { recursive: true });
  const original = join(root, "original.json");
  writeFileSync(original, "private fixture");
  symlinkSync(original, join(root, `var/session-frontends/${target}.mcp.json`));
  assert.throws(
    () =>
      roleChannel({ root, stateDir: join(root, "var") }, true, {
        ...session(),
        role: "reporting/reviewer",
        harness: "claude",
        id: target,
      }),
    /exact owned match/,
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
    launchSession({ ...session(), name: "coordinator" }, "/managed/socket", null, (args) => {
      calls.push(args);
      if (args[0] === "list-sessions") {
        return "codex-fixture";
      }
      if (args[0] === "list-windows") {
        assert.deepEqual(args.slice(1, 3), ["-t", "codex-fixture"]);
        return windows;
      }
      return args[0] === "new-window" ? "%9" : "";
    });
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

test("--new is limited to launching Claude sessions", async (t) => {
  await assert.rejects(main({}, ["check", "--new"]), /Unknown option --new for check/);
  const { ck, root, state } = startupFixture(t, { linkDependencies: false });
  await assert.rejects(
    launch(
      {
        ck,
        processes: () => [],
        panes: () => [],
        tmux: () => assert.fail("rejected --new touched tmux"),
      },
      ["--new", "--root", root, "coordinator"],
    ),
    /only Claude/,
  );
  state.roles[0]!.harness = "claude";
  const kit = join(root, "node_modules/@andornaut/coordination-kit");
  mkdirSync(join(kit, "dist"), { recursive: true });
  writeFileSync(
    join(kit, "package.json"),
    readFileSync(
      new URL("../node_modules/@andornaut/coordination-kit/package.json", import.meta.url),
    ),
  );
  writeFileSync(join(kit, "dist", "cli.js"), "", { flag: "wx" });
  const launches: any[] = [];
  await launch(
    {
      ck,
      processes: () => [],
      panes: () => [],
      tmux: (args) => {
        if (args[0] === "new-session") {
          launches.push(args.at(-1));
        }
        return args[0] === "new-session" ? "%1" : "";
      },
      output: () => {},
    },
    ["--new", "--held", "--root", root, "coordinator"],
  );
  assert.equal(launches.length, 1);
  assert.match(launches[0], new RegExp(`'--session-id' '${target}'`));
  assert.doesNotMatch(launches[0], /'--resume'/);
});

test("--held --new launches a fresh Claude handoff target that joins first", async (t) => {
  const { ck, root, state } = startupFixture(t);
  // The coordinator is registered on Codex only; Claude is the handoff target.
  state.roles[0]!.conversations = { codex: id, claude: null };
  const launches: string[] = [];
  let report: any;
  const ports: Ports = {
    ck,
    processes: () => [],
    panes: () => [],
    tmux: (args) => {
      if (args[0] === "new-session") {
        launches.push(String(args.at(-1)));
      }
      return args[0] === "new-session" ? "%1" : "";
    },
    output: (text) => (report = JSON.parse(text)),
  };
  const held = ["--harness", "claude", "--held", "--root", root, "coordinator"];
  await assert.rejects(
    launch({ ...ports, tmux: () => assert.fail("unchanged refusal touched tmux") }, held),
    /coordinator: no registered claude conversation/,
  );
  await launch(ports, ["--new", ...held]);
  const [session] = report.sessions;
  assert.match(session.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(session.registered, false);
  assert.equal(launches.length, 1);
  assert.match(launches[0]!, new RegExp(`'--session-id' '${session.id}'`));
  assert.doesNotMatch(launches[0]!, /'--resume'/);
  const brief = readFileSync(session.brief.path, "utf8");
  const ckCommand = `node '${join(root, "node_modules/@andornaut/coordination-kit/dist/cli.js")}' --root '${root}'`;
  assert.ok(brief.includes(`First run ${ckCommand} join coordinator,`));
  assert.ok(brief.includes(`\nUse ${ckCommand}\n`));
  assert.match(brief, /keep the handoff hold/);
  assert.equal(session.orientation.state, "not-sent");

  // A Codex target cannot be created, and --new needs --held.
  state.roles[0]!.conversations = { codex: null, claude: target };
  await assert.rejects(
    launch(ports, ["--new", "--held", "--harness", "codex", "--root", root, "coordinator"]),
    (error: Error) =>
      error.message.endsWith(
        "cannot create a Codex thread. Launch Codex in the role's tmux window " +
          `and run ${ckCommand} join coordinator there`,
      ),
  );
  state.roles[0]!.harness = "claude";
  state.roles[0]!.conversations = { codex: id, claude: null };
  await assert.rejects(
    launch(ports, ["--new", "--root", root, "coordinator"]),
    /coordinator: no registered claude conversation$/,
  );
});

test("a launch refuses a role whose working directory is missing", async (t) => {
  const { ck, root } = startupFixture(t);
  const cwd = join(dirname(root), "reporting");
  rmSync(cwd, { recursive: true });
  await assert.rejects(
    launch(
      {
        ck,
        processes: () => [],
        panes: () => [],
        tmux: () => assert.fail("a missing working directory touched tmux"),
        output: () => {},
      },
      ["--held", "--root", root, "reporting/reviewer"],
    ),
    new RegExp(`reporting/reviewer: working directory missing: ${cwd}`),
  );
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
    return "%1\tcodex-fixture\tcoordinator\t0\t40\t\t\t\tcodex\n%2\tcodex-fixture\tshell\t0\t50\t\t\t\tbash";
  });
  assert.deepEqual(panes[0]!.frontends, [frontend]);
  assert.deepEqual(
    panes.map((p) => p.shell),
    [false, true],
  );
});

test("process snapshot follows exact argv identity and CWD only", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "session-proc-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  mkdirSync(join(dir, "42"));
  writeFileSync(join(dir, "42/stat"), "42 (codex) S 41 0");
  writeFileSync(
    join(dir, "42/cmdline"),
    ["codex", "resume", "--remote", "unix:///socket", id, ""].join("\0"),
  );
  symlinkSync("/repo", join(dir, "42/cwd"));
  assert.deepEqual(processes(dir, "/socket"), [frontend]);
  mkdirSync(join(dir, "43"));
  writeFileSync(join(dir, "43/stat"), "43 (unrelated name) S 1 0");
  assert.deepEqual(processes(dir, "/socket"), [frontend, { pid: 43, ppid: 1 }]);
});

test("process snapshot marks wake channels below Claude frontends with their start time", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "session-proc-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  const fakeProcess = (pid: number, stat: string, cmdline: string[]) => {
    mkdirSync(join(dir, String(pid)));
    writeFileSync(join(dir, `${pid}/stat`), stat);
    writeFileSync(join(dir, `${pid}/cmdline`), [...cmdline, ""].join("\0"));
    symlinkSync("/repo", join(dir, `${pid}/cwd`));
  };
  // starttime is field 22 of stat, in clock ticks since the boot time btime.
  const started = (pid: number, ppid: number, ticks: number) =>
    `${pid} (node) S ${ppid} ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${ticks} 0 0`;
  const channel = ["node", "/ck/dist/cli.js", "--root", "/repo", "wake", "channel"];
  writeFileSync(join(dir, "stat"), "cpu 1 2 3\nbtime 1797000000\nprocesses 9\n");
  fakeProcess(50, "50 (claude) S 1 0", ["claude", "--resume", target]);
  fakeProcess(51, started(51, 50, 250), channel);
  fakeProcess(52, started(52, 50, 300), ["node", "/other/server.js"]);
  // A wake channel that no Claude frontend runs is not one of its channels.
  fakeProcess(53, started(53, 1, 300), channel);
  let asked = 0;
  const all = processes(dir, null, () => (asked++, 100));
  assert.deepEqual(
    all.filter((p) => !p.harness),
    [
      { pid: 51, ppid: 50, channel: true, startedAt: 1797000002500 },
      { pid: 52, ppid: 50 },
      { pid: 53, ppid: 1 },
    ],
  );
  assert.equal(asked, 1);
});

test("a Claude frontend's wake channel older than the installed Coordination Kit is reported", () => {
  const list = normaliseRoleList({
    revision: 1,
    root: "/repo",
    stateDir: "/repo/.coordination-kit",
    codexControlSocket: null,
    remote: "origin",
    apps: [
      { app: "coordinator", path: "/repo", branch: "main", short: "coordinator", brief: null },
    ],
    roles: [roleEntry("coordinator", { harness: "claude", conversations: { claude: target } })],
  });
  const installedAt = Date.parse("2026-12-18T02:00:00Z");
  const all = (startedAt: number): ProcessInfo[] => [
    { pid: 50, ppid: 1, harness: "claude", id: target, cwd: "/repo" },
    { pid: 51, ppid: 50, channel: true, startedAt },
  ];
  assert.deepEqual(
    staleChannelProblems(list, ["coordinator"], all(installedAt - 60_000), installedAt),
    [
      "coordinator: wake channel predates the installed Coordination Kit; " +
        "reconnect /mcp or restart the session",
    ],
  );
  // A channel started after the install, or within the clock tolerance of it, is current.
  for (const startedAt of [installedAt + 1000, installedAt - 1000]) {
    assert.deepEqual(staleChannelProblems(list, ["coordinator"], all(startedAt), installedAt), []);
  }
  // Another conversation's channel and a channel without a start time are not reported.
  const other = all(0).map((p) => (p.harness ? { ...p, id: "other" } : p));
  assert.deepEqual(staleChannelProblems(list, ["coordinator"], other, installedAt), []);
  const unknown = { ...all(0)[1]! };
  delete unknown.startedAt;
  assert.deepEqual(
    staleChannelProblems(list, ["coordinator"], [all(0)[0]!, unknown], installedAt),
    [],
  );
});

test("dead resume uses new quoted command and exact markers, never kill or send-keys", () => {
  const calls: any[] = [];
  const current: Session = {
    ...session(),
    state: "dead",
    pane: "%1",
    cwd: "/repo/it's here",
  };
  launchSession(current, "/managed/socket", "original+marker/path", (args) => {
    calls.push(args);
    return "";
  });
  assert.deepEqual(calls[0].slice(0, 5), ["respawn-pane", "-t", "%1", "-c", current.cwd]);
  assert.match(calls[0][5], /CODEX_CONTROL_SOCKET=/);
  assert.match(calls[0][5], /^tmux set-option -p -t "\$TMUX_PANE" remain-on-exit on && exec /);
  assert.equal(
    calls.some((args) => args[0] === "kill-pane" || args[0] === "send-keys"),
    false,
  );
  assert.equal(
    calls.find((args) => args.includes("@session-handoff-marker")).at(-1),
    "original+marker/path",
  );
});

test("a missing session joins its existing tmux session", () => {
  const calls: any[] = [];
  const result = launchSession(session(), "/managed/socket", null, (args) => {
    calls.push(args);
    return args[0] === "list-sessions" ? "codex-fixture" : args[0] === "new-window" ? "%2" : "";
  });
  assert.equal(result.action, "launch-requested");
  const created = calls.find((args) => args[0] === "new-window");
  assert.equal(created.includes("codex-fixture:"), true);
  assert.equal(created[created.indexOf("-n") + 1], "coordinator");
});

// workspace-kit.json with the fixture session settings.
function writeWorkspace(root: string) {
  writeFileSync(join(root, "workspace-kit.json"), JSON.stringify({ schema: 3, ...settings }));
}

function startupFixture(t: TestContext, { linkDependencies = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "session-startup-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  const root = join(dir, "repo");
  mkdirSync(join(root, ".coordination-kit"), { recursive: true });
  mkdirSync(join(dir, "reporting"));
  writeWorkspace(root);
  if (linkDependencies) {
    symlinkSync(
      fileURLToPath(new URL("../node_modules", import.meta.url)),
      join(root, "node_modules"),
      "dir",
    );
  }
  const state = roleState(dir);
  return { root, state, ck: coordinationKit(state) };
}

test("status accepts only exact runtime ownership and preserves live panes", async (t) => {
  const { ck, root } = startupFixture(t);
  const owner = { ...frontend, cwd: root };
  const exact = { ...pane, frontends: [owner] };
  const unmarked = { ...exact, role: "", harness: "", id: "" };
  const shell = { ...exact, frontends: [], shell: true };
  const dead = { ...exact, frontends: [], dead: true };
  const selection = ["--root", root, "coordinator"];
  const scenarios: [string, Pane[], ProcessInfo[], string][] = [
    ["pane without markers", [unmarked], [owner], "live"],
    [
      "local-only frontend",
      [{ ...exact, frontends: [{ ...owner, remoteRequested: false }] }],
      [],
      "live",
    ],
    ["duplicate panes", [exact, { ...exact, pane: "%2" }], [owner], "blocked"],
    ["foreign pane ID", [{ ...exact, id: target }], [owner], "blocked"],
    [
      "foreign native root",
      [{ ...exact, frontends: [{ ...owner, cwd: "/wrong" }] }],
      [],
      "blocked",
    ],
    ["unrecognized child", [{ ...unmarked, frontends: [] }], [], "blocked"],
    ["exact inactive shell", [shell], [], "dead"],
    ["inactive shell without exact marker", [{ ...shell, role: "" }], [], "blocked"],
    ["inactive shell with a live owner", [shell], [owner], "blocked"],
    ["dead pane without exact marker", [{ ...dead, role: "" }], [], "blocked"],
    [
      "unreadable possible owner",
      [],
      [{ pid: 43, harness: "codex", cwd: root, unreadable: "cmdline" }],
      "blocked",
    ],
  ];
  for (const [name, panes, owners, expected] of scenarios) {
    let observed: any;
    // eslint-disable-next-line no-await-in-loop
    await main(
      {
        ck,
        processes: () => owners,
        panes: () => panes,
        tmux: () => assert.fail("status must leave tmux untouched"),
        output: (text) => ([observed] = JSON.parse(text).sessions),
      },
      ["status", ...selection],
    );
    assert.equal(observed.state, expected, name);
    if (name === "local-only frontend") {
      assert.equal(observed.remoteRequested, false);
    }
  }
  // Handoff preparation inspects the sessions as they would launch on the other harness.
  let report: any;
  assert.equal(
    await main(
      {
        ck,
        processes: () => [],
        panes: () => [],
        output: (text) => (report = JSON.parse(text)),
      },
      ["status", ...selection, "--harness", "claude"],
    ),
    0,
  );
  assert.equal(report.sessions[0].harness, "claude");
  assert.equal(report.sessions[0].id, target);
  assert.equal(report.sessions[0].tmuxSession, "claude-fixture");
  assert.equal(report.sessions[0].state, "missing");
  await assert.rejects(
    main({}, ["status", "--root", root, "--harness", "claude"]),
    /--harness needs at least one ADDRESS/,
  );
});

test("read-only status defaults to every role and reports an unbound role", async (t) => {
  const { ck, root, state } = startupFixture(t);
  state.roles[1]!.conversations = {
    ...state.roles[1]!.conversations,
    claude: null,
  };
  let report: any;
  const ports: Ports = {
    ck,
    processes: () => [],
    panes: () => [],
    output: (text) => (report = JSON.parse(text)),
  };
  assert.equal(await main(ports, ["status", "--root", root]), 0);
  assert.deepEqual(
    report.sessions.map(({ role }: { role: string }) => role),
    ["coordinator", "reporting/reviewer"],
  );
  const art = report.sessions.find(({ role }: { role: string }) => role === "reporting/reviewer");
  assert.equal(art.state, "unbound");
  assert.equal(art.id, null);
  assert.equal(Object.hasOwn(art, "brief"), false);
  assert.match(art.reason, /no registered claude conversation/);
  await assert.rejects(main(ports, ["resume", "--root", root]), /Unknown command: resume/);
  await assert.rejects(main(ports, ["brief", "--root", root]), /needs at least one ADDRESS/);
});

test("orientation reuses its ID and reports an ambiguous send with its cause", (t) => {
  const { ck, root } = startupFixture(t);
  const calls: any[] = [];
  const brief = {
    hash: "brief-hash",
    path: "/repo/var/session-briefs/brief.md",
  };
  const sending = sendingKit(ck, (args) => {
    calls.push(args);
    return {
      duplicate: calls.length > 1,
      message: { state: "sent" },
      wake: { status: "accepted" },
    };
  });
  const ports: Ports = {
    env: { CODEX_THREAD_ID: id },
    ck: (workspace, args, env) => {
      assert.equal(env?.CODEX_THREAD_ID, undefined, "sends as the operator");
      return sending(workspace, args, env);
    },
  };
  const first = queueOrientation(ports, root, session(), brief);
  const second = queueOrientation(ports, root, session(), brief);
  assert.equal(first.id, second.id);
  assert.equal(first.state, "sent");
  assert.equal(calls.length, 2, "one send per orientation, no dispatch");
  for (const flag of ["dispatch", "message", "--from", "unblock"]) {
    assert.equal(calls.flat().includes(flag), false, flag);
  }
  const failing: Ports = { ck: () => ({ status: 1, stdout: "", stderr: "store locked" }) };
  const failure = queueOrientation(failing, root, session(), brief);
  assert.equal(failure.id, first.id);
  assert.equal(failure.state, "unavailable");
  assert.equal(
    failure.reason,
    "The store send outcome is unverified: coordination-kit msg send failed: store locked",
  );
  assert.equal(
    failure.nextAction,
    `Check coordination-kit msg peek ${first.id} with the canonical coordinator root before any retry`,
  );
});

test("brief CLI writes orientation only and never launches or messages", async (t) => {
  const { ck, root, state } = startupFixture(t);
  // The reviewer's app brief and then its role brief follow its facts verbatim.
  const appDocument = "# Reporting\n\nShare each fixture report.\n";
  const document = "# Reviewer\n\nReview each fixture release.\n";
  mkdirSync(join(root, "docs/roles"), { recursive: true });
  writeFileSync(join(root, "docs/roles/reporting.md"), appDocument);
  writeFileSync(join(root, "docs/roles/reviewer.md"), document);
  state.appBriefs = { reporting: join(root, "docs/roles/reporting.md") };
  state.roles[1]!.brief = join(root, "docs/roles/reviewer.md");
  let output: any;
  await main(
    {
      ck: sendingKit(ck, () => assert.fail("artifact command sent message")),
      processes: () => [],
      panes: () => [],
      tmux: () => assert.fail("artifact command launched frontend"),
      output: (text) => {
        output = JSON.parse(text);
      },
    },
    ["brief", "--root", root, "coordinator", "reporting/reviewer", "--held"],
  );
  assert.deepEqual(
    output.sessions.map(({ state }: Session) => state),
    ["missing", "missing"],
  );
  assert.equal(output.sessions[0].cwd, root);
  assert.equal(output.sessions[1].cwd, join(dirname(root), "reporting"));
  assert.equal(Object.hasOwn(output.sessions[1], "worktree"), false);
  const read = (session: Session) => readFileSync(session.brief!.path, "utf8");
  const [coordinator, reviewer] = output.sessions.map(read);
  assert.match(coordinator, /^Role coordinator on codex\./m);
  const command = cliCommand(installedMessaging(root).cli!, root);
  const dir = dirname(root);
  const expected = [
    "Orientation only. Preserve native questions, WIP and independent holds.",
    `Role reporting/reviewer on claude. Conversation ${target}. Registry revision 14.`,
    `Use ${command}`,
    "Checkpoint .coordination-kit/handoffs/reporting/reviewer/current.md.",
    `Working directory ${dir}/reporting.`,
    "Preserve the handoff hold.",
    "Follow the registered scope and preserve active holds and pending decisions.",
    "",
    "## App brief: docs/roles/reporting.md",
    "",
    appDocument,
    "## Role brief: docs/roles/reviewer.md",
    "",
    document,
  ].join("\n");
  assert.equal(reviewer, expected);
  assert.doesNotMatch(coordinator, /brief:/);
});

for (const mode of [
  "normal",
  "delayed",
  "held",
  "unverified",
  "wrong-pane",
  "changed-during-wait",
]) {
  test(`resume startup boundary: ${mode}`, async (t) => {
    const { ck, root, state } = startupFixture(t);
    let launched = false;
    let output: any;
    let waits = 0;
    const calls: any[] = [];
    const currentFrontend = { ...frontend, cwd: root };
    const ports: Ports = {
      ck: sendingKit(ck, (args) => {
        calls.push(args);
        return { message: { state: "sent" }, wake: { status: "accepted" } };
      }),
      processes: () => (launched ? [currentFrontend] : []),
      panes: () =>
        launched
          ? [
              {
                ...pane,
                pane: mode === "wrong-pane" ? "%2" : pane.pane,
                frontends: [currentFrontend],
              },
            ]
          : [],
      startupWait: async (ms) => {
        assert.equal(ms, 250);
        waits++;
        if (mode === "delayed" && waits === 2) {
          launched = true;
        }
        if (mode === "changed-during-wait") {
          state.revision++;
        }
      },
      tmux: (args) => {
        calls.push(args);
        if (args[0] === "new-window" || args[0] === "new-session") {
          if (!["unverified", "delayed", "changed-during-wait"].includes(mode)) {
            launched = true;
          }
          return "%1";
        }
        return "";
      },
      output: (text) => {
        output = JSON.parse(text);
      },
    };
    const args = ["--root", root, "coordinator", ...(mode === "held" ? ["--held"] : [])];
    await launch(ports, args);
    const sent = calls.filter((args) => args.includes("msg"));
    const shouldSend = mode === "normal" || mode === "delayed";
    assert.equal(sent.length, shouldSend ? 1 : 0);
    assert.equal(output.sessions[0].orientation.state, shouldSend ? "sent" : "not-sent");
    assert.equal(waits, { delayed: 2, unverified: 8, "changed-during-wait": 1 }[mode] ?? 0);
    const created = calls.find((args) => args.includes("new-session"));
    if (created) {
      assert.equal(created.at(-1).includes("brief.md"), false);
      assert.equal(created[created.indexOf("-n") + 1], "coordinator");
    }
  });
}

test("delayed frontend visibility requires explicit guarded orientation completion", async (t) => {
  const { ck, root } = startupFixture(t);
  let visible = false;
  let output: any;
  const messages: any[] = [];
  const stored = new Map();
  const ports: Ports = {
    processes: () => (visible ? [{ ...frontend, cwd: root }] : []),
    panes: () => (visible ? [{ ...pane, frontends: [{ ...frontend, cwd: root }] }] : []),
    startupWait: async () => {},
    tmux: (args) => (args[0] === "new-session" ? "%1" : ""),
    ck: sendingKit(ck, (args) => {
      messages.push(args);
      // The store send seam: a repeated ID with identical content stores nothing new.
      const option = (name: string) => String(args[args.indexOf(name) + 1]);
      const id = operatorMessageId(option("--key"));
      const record = {
        id,
        to: option("--to"),
        body: readFileSync(option("--body-file"), "utf8"),
      };
      const duplicate = stored.has(id);
      if (duplicate) {
        assert.deepEqual(stored.get(id), record, "id-conflict");
      }
      stored.set(id, record);
      return {
        duplicate,
        message: { id, state: "sent" },
        wake: { status: "accepted" },
      };
    }),
    output: (text) => {
      output = JSON.parse(text);
    },
  };
  const selection = ["--root", root, "coordinator"];
  await launch(ports, selection);
  assert.equal(output.sessions[0].orientation.state, "not-sent");
  assert.match(output.sessions[0].orientation.nextAction, /brief --send coordinator/);
  assert.deepEqual(messages, []);
  visible = true;
  ports.tmux = () => assert.fail("live completion mutated tmux");
  await launch(ports, selection);
  assert.deepEqual(messages, []);
  assert.equal(await main(ports, ["brief", "--send", ...selection]), 0);
  const first = output.sessions[0].orientation;
  assert.equal(first.state, "sent");
  assert.equal(first.wake, "accepted");
  assert.equal(first.handling, "unverified");
  await main(ports, ["brief", "--send", ...selection]);
  assert.equal(output.sessions[0].orientation.id, first.id);
  assert.equal(messages.length, 2);
  assert.deepEqual([...stored.keys()], [first.id]);
  assert.equal(stored.get(first.id).to, "coordinator");
  assert.equal(
    (messages.flat() as string[]).includes("--intent"),
    false,
    "orientation uses the default queue intent",
  );
});

for (const mode of ["blocked", "missing", "local-only", "role-check", "changed-registry"]) {
  test(`explicit brief send preserves unavailable or protected owner: ${mode}`, async (t) => {
    const fixture = startupFixture(t);
    const { root, state } = fixture;
    const ck = mode === "role-check" ? failingRoleCheck(fixture.ck, ["coordinator"]) : fixture.ck;
    let snapshots = 0;
    const ports: Ports = {
      ck: sendingKit(ck, () => assert.fail("ineligible owner messaged")),
      processes: () => {
        if (++snapshots === 2 && mode === "changed-registry") {
          state.revision++;
        }
        return mode === "missing" ? [] : [{ ...frontend, cwd: root }];
      },
      panes: (all) =>
        mode === "missing"
          ? []
          : [
              {
                ...pane,
                frontends: [
                  {
                    ...all[0],
                    id: mode === "blocked" ? target : id,
                    remoteRequested: mode !== "local-only",
                  },
                ],
              },
            ],
      tmux: () => assert.fail("brief send touched tmux"),
      output: (text) => {
        const [session] = JSON.parse(text).sessions;
        const result = session.orientation;
        assert.equal(result.state, "not-sent");
        assert.match(result.id, /^[0-9a-f-]{36}$/);
        if (mode === "role-check") {
          assert.equal(session.state, "blocked");
          assert.equal(session.reason, "coordination-kit role check failed");
          assert.equal(session.roleCheck.ok, false);
          assert.deepEqual(
            session.roleCheck.roles.map(({ address, problem }: any) => [address, problem]),
            [["coordinator", "socket-unavailable"]],
          );
        }
      },
    };
    assert.equal(await main(ports, ["brief", "--send", "--root", root, "coordinator"]), 1);
    if (mode === "role-check") {
      assert.deepEqual((ck as { checks?: string[][] }).checks, [["coordinator"]]);
    }
  });
}

test("Claude brief send reaches a verified live Claude session", async (t) => {
  const { ck, root, state } = startupFixture(t);
  state.roles[0]!.harness = "claude";
  const claude = { ...frontend, harness: "claude", id: target, cwd: root };
  const messages: any[] = [];
  let output: any;
  const ports: Ports = {
    ck: sendingKit(ck, (args) => {
      messages.push(args);
      return { duplicate: false, message: { state: "sent" }, wake: { status: "accepted" } };
    }),
    processes: () => [claude],
    panes: () => [
      {
        ...pane,
        session: "claude-fixture",
        harness: "claude",
        id: target,
        frontends: [claude],
      },
    ],
    tmux: () => assert.fail("brief send touched tmux"),
    output: (text) => {
      output = JSON.parse(text);
    },
  };
  const send = ["brief", "--send", "--root", root, "coordinator"];
  assert.equal(await main(ports, send), 0);
  assert.equal(output.sessions[0].harness, "claude");
  assert.equal(output.sessions[0].orientation.state, "sent");
  assert.equal(messages.length, 1);
  // A failed send leaves the outcome unverified, which exits 1 like an unsent brief.
  const failing: Ports = {
    ...ports,
    ck: (workspace, args, env) =>
      args[0] === "msg"
        ? { status: 1, stdout: "", stderr: "store locked" }
        : ck(workspace, args, env),
  };
  assert.equal(await main(failing, send), 1);
  assert.equal(output.sessions[0].orientation.state, "unavailable");
});

test("Claude brief send needs Remote Control only when claude.remoteControl is on", async (t) => {
  const { ck, root, state } = startupFixture(t);
  state.roles[0]!.harness = "claude";
  const claude = { ...frontend, harness: "claude", id: target, cwd: root, remoteRequested: false };
  let output: any;
  const ports = (remoteControl: boolean): Ports => ({
    ck: sendingKit(ck, () => ({
      duplicate: false,
      message: { state: "sent" },
      wake: { status: "accepted" },
    })),
    readWorkspaceSettings: () => ({
      tmux: { namespace: "fixture" },
      claude: { remoteControl, remoteControlTitlePrefix: undefined },
      deliveryManaged: false,
      deliveryNotify: [],
    }),
    processes: () => [claude],
    panes: () => [
      { ...pane, session: "claude-fixture", harness: "claude", id: target, frontends: [claude] },
    ],
    tmux: () => assert.fail("brief send touched tmux"),
    output: (text) => {
      output = JSON.parse(text);
    },
  });
  const send = ["brief", "--send", "--root", root, "coordinator"];
  assert.equal(await main(ports(false), send), 0);
  assert.equal(output.sessions[0].orientation.state, "sent");
  assert.deepEqual(output.problems, []);
  assert.equal(await main(ports(true), send), 1);
  assert.equal(output.sessions[0].orientation.state, "not-sent");
  assert.deepEqual(output.problems, [
    "coordinator: live frontend lacks matching remote configuration; preserved",
  ]);
});

test("send flag cannot add messaging to other commands", async () => {
  await assert.rejects(main({}, ["check", "--send"]), /Unknown option --send for check/);
  await assert.rejects(
    main({}, ["brief", "coordinator", "--send", "--held"]),
    /cannot be combined/,
  );
});

test("a handoff marker is accepted only for start", async () => {
  for (const command of ["check", "status", "brief"]) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(
      main({}, [command, "--handoff-marker", "fixture"]),
      new RegExp(`Unknown option --handoff-marker for ${command}`),
    );
  }
});

test("removed forms are usage errors without aliases", async () => {
  for (const argv of [
    ["resume", "coordinator"],
    ["check", "--role", "coordinator"],
    ["brief", "coordinator", "--dispatch"],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(main({}, argv), /Unknown (command|option)/);
  }
});

test("help comes from the command table without inspecting the workspace", async () => {
  let output: any;
  const ports: Ports = { output: (value) => (output = value) };
  await main(ports, ["--help", "--root", "/nonexistent-coordinator"]);
  assert.match(output, /Commands:\n {2}check \[ADDRESS\.\.\.\]/);
  assert.match(output, /\n {2}--version \[--json\] +Print the version/);
  for (const command of ["status", "brief", "start", "stop"]) {
    assert.match(output, new RegExp(`\\n  ${command}\\b`));
  }
  assert.doesNotMatch(output, /resume|--role|--no-brief|--dispatch|--send/);
  await main(ports, ["brief", "-h", "--root", "/nonexistent-coordinator"]);
  assert.match(output, /Usage: workspace-kit brief ADDRESS\.\.\. \[options\]/);
  assert.match(output, /--send/);
  assert.match(output, /--held/);
  assert.doesNotMatch(output, /--new|--handoff-marker/);
  await main(ports, ["check", "--help"]);
  assert.match(output, /Usage: workspace-kit check \[ADDRESS\.\.\.\] \[options\]/);
  assert.doesNotMatch(output, /--send|--new|--handoff-marker|--harness|--held/);
  assert.match(output, /--root DIR/);
});
