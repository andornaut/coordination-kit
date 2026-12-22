import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { test, type TestContext, vi } from "vitest";

import { parseCommand, workspaceRoot } from "./command-line.ts";
import { resolveRequest } from "./coordination-cli.ts";
import { cliCommand, installedMessaging } from "./installed-kits.ts";
import type { Refusal } from "./refusal.ts";
import {
  handoffLaunchPrompt,
  operatorMessageId,
  queueOrientation,
} from "./session-instructions.ts";
import { inspectPanes, processes } from "./session-observation.ts";
import { marker, quote } from "./session-plan.ts";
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
import type {
  CkPort,
  LaunchMode,
  Pane,
  Ports,
  ProcessInfo,
  Session,
  SessionSettings,
} from "./types.ts";

// The launch that start runs for each selected role, with its sessions sent to ports.output.
const launch = async (ports: Ports, args: string[]) => {
  const request = parseCommand(["start", ...args]);
  const root = workspaceRoot(ports.env ?? process.env, request);
  const sessions = await launchSessions(ports, resolveRequest(ports, root, request));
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
  mode: "auto",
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
  tmuxSessionSuffix: "fixture",
  claude: { mode: "auto", remoteControl: true },
  codex: { mode: "auto" },
  mistral: { mode: "auto" },
};
const session = (): Session => ({
  role: "coordinator",
  harness: "codex",
  mode: "auto",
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
  assert.equal(report.schema, 2);
  assert.deepEqual(report.warnings, []);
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
      schema: 1,
      ok: true,
      problems: [],
      revision: state.revision,
      roles: [
        {
          address: "coordinator",
          harness: "codex",
          conversation: id,
          bound: true,
          exists: true,
          socket: true,
        },
      ],
      warnings: [],
    },
  });
  const deliveryUnavailable = {
    code: "delivery-unavailable",
    message: "delivery-kit status unavailable: Delivery Kit status did not describe the runner",
  };
  assert.deepEqual(report.problems, [deliveryUnavailable]);
  assert.deepEqual(
    ck.calls.slice(-2).map(({ args }) => args.slice(0, 4)),
    [
      ["role", "check", "coordinator"],
      ["status", "--format", "json"],
    ],
  );
  state.roles[0]!.conversations = { claude: target, codex: null, mistral: null };
  assert.equal(await main(ports, ["status", "--root", root, "coordinator"]), 0);
  assert.equal(report.roleCheck.passed, false);
  assert.equal(report.sessions[0].state, "unbound");
  // Coordination Kit's role check problems keep their own codes.
  assert.deepEqual(report.problems, [
    {
      code: "role-unbound",
      message: "coordinator: the role has no conversation on its harness",
      subject: "coordinator",
    },
    deliveryUnavailable,
  ]);
  // An unreadable store leaves every count unknown rather than zero.
  state.coordination = { store: { status: "unavailable", reason: "store-unreadable" } };
  assert.equal(await main(ports, ["status", "--root", root, "coordinator"]), 0);
  assert.deepEqual(report.coordination, {
    status: "unavailable",
    reason: "store unavailable: store-unreadable",
    roles: { coordinator: { pendingQuestions: null, activeHolds: null, unread: null } },
  });
  assert.deepEqual(
    report.problems.find(({ code }: { code: string }) => code === "coordination-unavailable"),
    {
      code: "coordination-unavailable",
      message: "coordination-kit status unavailable: store unavailable: store-unreadable",
    },
  );
});

test("status is complete only when it read every source for the selected roles", async (t) => {
  const { ck, root, state } = startupFixture(t);
  const runner = { status: "not running", runnerLockHeld: false, loopLockHeld: false };
  let report: any;
  const base: Ports = {
    ck,
    processes: () => [],
    panes: () => [],
    dk: () => ({ status: 0, stdout: JSON.stringify({ schema: 1, runner, apps: [] }) }),
    output: (text) => (report = JSON.parse(text)),
  };
  const status = async (ports: Partial<Ports> = {}) => {
    assert.equal(await main({ ...base, ...ports }, ["status", "--root", root, "coordinator"]), 0);
    return report;
  };
  assert.equal((await status()).complete, true);
  assert.deepEqual(report.problems, []);
  // A role check that runs and reports a failing role is a complete read.
  const failing = await status({ ck: failingRoleCheck(ck, ["coordinator"]) });
  assert.equal(failing.roleCheck.passed, false);
  assert.equal(failing.complete, true);
  const failCk =
    (command: string): CkPort =>
    (dir, args, env) =>
      args.slice(0, 2).join(" ") === command
        ? { status: 2, stdout: "", stderr: "fixture failure" }
        : ck(dir, args, env);
  const unavailable: [string[], Partial<Ports>][] = [
    [["role-check-unavailable"], { ck: failCk("role check") }],
    // One failed `coordination-kit status` loses both the wake pause and the store.
    [["wakes-unavailable", "coordination-unavailable"], { ck: failCk("status --format") }],
    [
      ["delivery-unavailable"],
      { dk: () => ({ status: 1, stdout: "", stderr: "fixture failure" }) },
    ],
    [
      ["tmux-unavailable"],
      {
        panes: () => {
          throw new Error("tmux inspection unavailable");
        },
      },
    ],
  ];
  for (const [codes, ports] of unavailable) {
    // eslint-disable-next-line no-await-in-loop
    const partial = await status(ports);
    assert.equal(partial.complete, false, codes.join());
    assert.deepEqual(
      partial.problems.map((entry: { code: string }) => entry.code),
      codes,
    );
  }
  assert.deepEqual(
    report.sessions.map((entry: Session) => [entry.state, entry.reason]),
    [["blocked", "tmux inspection unavailable"]],
  );
  assert.deepEqual(report.problems, [
    {
      code: "tmux-unavailable",
      message: "coordinator: tmux inspection unavailable",
      subject: "coordinator",
    },
  ]);
  state.coordination = { store: { status: "unavailable", reason: "store-unreadable" } };
  assert.equal((await status()).complete, false);
  // The store is absent when nothing is recorded yet, which is a complete read.
  state.coordination = { store: { status: "absent" } };
  assert.equal((await status()).complete, true);
});

test("Claude channel refuses a symlink config without changing its target", (t) => {
  const { root } = startupFixture(t);
  mkdirSync(join(root, ".workspace-kit/session-frontends"), { recursive: true });
  const original = join(root, "original.json");
  writeFileSync(original, "private fixture");
  symlinkSync(original, join(root, `.workspace-kit/session-frontends/${target}.mcp.json`));
  assert.throws(
    () =>
      roleChannel({ root, stateDir: join(root, ".workspace-kit") }, true, {
        ...session(),
        role: "reporting/reviewer",
        harness: "claude",
        id: target,
      }),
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
  const { ck, root, state } = startupFixture(t, { bare: true });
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
  state.handoffs = { "ho-1": { state: "preparing", to: "claude", roles: ["coordinator"] } };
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
  let report: any;
  const ports: Ports = {
    ck,
    processes: () => [],
    panes: () => [],
    tmux: (args) => {
      if (args[0] === "new-session") {
        launches.push(args.at(-1));
      }
      return args[0] === "new-session" ? "%1" : "";
    },
    output: (text) => (report = JSON.parse(text)),
    startupWait: async () => {},
  };
  // Without --handoff, --new creates the registered conversation.
  await launch(ports, ["--new", "--root", root, "coordinator"]);
  assert.equal(launches.length, 1);
  assert.match(launches[0], new RegExp(`'--session-id' '${target}'`));
  assert.doesNotMatch(launches[0], /'--resume'/);
  assert.equal(Object.hasOwn(report.sessions[0], "registered"), false);
  assert.equal(report.sessions[0].initialPrompt, undefined);
  assert.doesNotMatch(launches[0], /Prepare handoff/);
  // With --handoff, a role with a registered Claude conversation still gets a fresh one.
  await launch(ports, ["--new", "--handoff", "ho-1", "--root", root, "coordinator"]);
  const [session] = report.sessions;
  assert.notEqual(session.id, target);
  assert.equal(session.registered, false);
  assert.equal(launches.length, 2);
  assert.match(launches[1], new RegExp(`'--session-id' '${session.id}'`));
  assert.doesNotMatch(launches[1], /'--resume'/);
  assert.match(readFileSync(session.instructions.path, "utf8"), /\nNot registered yet: first run /);
});

test("--handoff --new launches a fresh Claude handoff target that joins first", async (t) => {
  const { ck, root, state } = startupFixture(t);
  // The coordinator is registered on Codex only; Claude is the handoff target.
  state.roles[0]!.conversations = { codex: id, claude: null, mistral: null };
  state.handoffs = {
    "ho-1": { state: "preparing", to: "claude", roles: ["coordinator"] },
    "ho-2": { state: "sent", to: "codex", roles: ["coordinator"] },
  };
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
  const held = ["--handoff", "ho-1", "--root", root, "coordinator"];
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
  const instructions = readFileSync(session.instructions.path, "utf8");
  const ckCommand = `node '${join(root, "node_modules/@andornaut/coordination-kit/dist/cli.js")}' --root '${root}'`;
  assert.ok(
    instructions.includes(
      `\nNot registered yet: first run ${ckCommand} role join coordinator and keep the handoff hold.\n`,
    ),
  );
  assert.ok(instructions.includes(`\nCLI: ${ckCommand}\n`));
  assert.equal(session.orientation.state, "not-sent");
  assert.equal(session.initialPrompt, "requested");
  const prompt = handoffLaunchPrompt(root, session, "ho-1", session.instructions);
  assert.ok(launches[0]!.endsWith(quote(prompt)), "one exact quoted positional prompt");
  assert.match(prompt, /role join coordinator from this target session/);
  assert.ok(prompt.includes(session.instructions.path));
  assert.ok(prompt.includes(root));
  assert.match(prompt, /handoff show ho-1/);
  assert.match(prompt, /skill's deterministic coordinating target selection/);
  assert.match(prompt, /Collect the inbox and resume approved role work only after completion/);

  // A Codex target cannot be created, and --new needs --handoff.
  state.roles[0]!.conversations = { codex: null, claude: target, mistral: null };
  await assert.rejects(
    launch(ports, ["--new", "--handoff", "ho-2", "--root", root, "coordinator"]),
    (error: Error) =>
      error.message.endsWith(
        "cannot create a Codex thread. Launch Codex in the role's tmux window " +
          `and run ${ckCommand} role join coordinator there`,
      ),
  );
  // A registered Codex target is refused too: --new creates only Claude and Mistral conversations.
  state.roles[0]!.conversations = { codex: id, claude: target, mistral: null };
  await assert.rejects(
    launch(ports, ["--new", "--handoff", "ho-2", "--root", root, "coordinator"]),
    /--new creates only Claude and Mistral conversations/,
  );
  state.roles[0]!.harness = "claude";
  state.roles[0]!.conversations = { codex: id, claude: null, mistral: null };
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
      ["--root", root, "reporting/reviewer"],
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

test("process snapshot follows exact argv identity and CWD only", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "session-proc-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  mkdirSync(join(dir, "42"));
  writeFileSync(join(dir, "42/stat"), "42 (codex) S 41 0");
  writeFileSync(
    join(dir, "42/cmdline"),
    ["codex", "resume", "--approve-for-me", "--remote", "unix:///socket", id, ""].join("\0"),
  );
  symlinkSync("/repo", join(dir, "42/cwd"));
  assert.deepEqual(processes(dir, "/socket"), [frontend]);
  mkdirSync(join(dir, "43"));
  writeFileSync(join(dir, "43/stat"), "43 (unrelated name) S 1 0");
  assert.deepEqual(processes(dir, "/socket"), [frontend, { pid: 43, ppid: 1 }]);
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
  const { claude, codex, tmuxSessionSuffix } = settings;
  writeFileSync(
    join(root, "workspace-kit.json"),
    JSON.stringify({ schema: 6, tmuxSessionSuffix, harnesses: { claude, codex } }),
  );
}

/** A startup root whose node_modules links to this checkout's dependencies, or a `bare` one without them. */
function startupFixture(t: TestContext, { bare = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "session-startup-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  const root = join(dir, "repo");
  mkdirSync(join(root, ".coordination-kit"), { recursive: true });
  mkdirSync(join(dir, "reporting"));
  writeWorkspace(root);
  if (!bare) {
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
  const { ck, root, state } = startupFixture(t);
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
    let codes: string[] = [];
    // eslint-disable-next-line no-await-in-loop
    await main(
      {
        ck,
        processes: () => owners,
        panes: () => panes,
        tmux: () => assert.fail("status must leave tmux untouched"),
        output: (text) => {
          const parsed = JSON.parse(text);
          [observed] = parsed.sessions;
          codes = parsed.problems.map(({ code }: { code: string }) => code);
        },
      },
      ["status", ...selection],
    );
    assert.equal(observed.state, expected, name);
    if (name === "local-only frontend") {
      assert.ok(codes.includes("remote-configuration-mismatch"), name);
    }
  }
  // Handoff preparation inspects the handoff's sessions as they would launch on its target
  // harness. Without ADDRESS, status selects the handoff's roles.
  state.handoffs = { "ho-1": { state: "preparing", to: "claude", roles: ["coordinator"] } };
  let report: any;
  const inspect: Ports = {
    ck,
    processes: () => [],
    panes: () => [],
    output: (text) => (report = JSON.parse(text)),
  };
  for (const args of [
    ["status", ...selection, "--handoff", "ho-1"],
    ["status", "--root", root, "--handoff", "ho-1"],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await main(inspect, args), 0);
    assert.deepEqual(
      report.sessions.map((entry: Session) => entry.role),
      ["coordinator"],
    );
    assert.equal(report.sessions[0].harness, "claude");
    assert.equal(report.sessions[0].id, target);
    assert.equal(report.sessions[0].tmuxSession, "claude-fixture");
    assert.equal(report.sessions[0].state, "missing");
  }
  // An ADDRESS outside the handoff, a missing handoff and a closed one are refused.
  await assert.rejects(
    main(inspect, ["status", "--root", root, "--handoff", "ho-1", "reporting"]),
    (error: Refusal) =>
      error.code === "address-not-in-handoff" &&
      error.detail.address === "reporting" &&
      error.detail.handoff === "ho-1",
  );
  await assert.rejects(
    main(inspect, ["status", "--root", root, "--handoff", "ho-9"]),
    (error: Refusal) => error.code === "handoff-missing" && error.detail.handoff === "ho-9",
  );
  state.handoffs["ho-1"]!.state = "completed";
  await assert.rejects(
    main(inspect, ["status", "--root", root, "--handoff", "ho-1"]),
    (error: Refusal) =>
      error.code === "handoff-closed" &&
      error.detail.state === "completed" &&
      /preparing or sent/.test(error.detail.reason ?? ""),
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
  assert.equal(Object.hasOwn(art, "instructions"), false);
  assert.match(art.reason, /no registered claude conversation/);
  await assert.rejects(
    main(ports, ["instructions", "--root", root]),
    /instructions needs ADDRESS\.\.\. or --handoff ID/,
  );
});

test("orientation reuses its ID and reports an ambiguous send with its cause", (t) => {
  const { ck, root } = startupFixture(t);
  const calls: any[] = [];
  const instructions = {
    hash: "instructions-hash",
    path: "/repo/.workspace-kit/session-instructions/instructions.md",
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
  const first = queueOrientation(ports, root, session(), instructions);
  const second = queueOrientation(ports, root, session(), instructions);
  assert.equal(first.id, second.id);
  assert.equal(first.state, "sent");
  assert.equal(calls.length, 2, "one send per orientation");
  const failing: Ports = { ck: () => ({ status: 1, stdout: "", stderr: "store locked" }) };
  const failure = queueOrientation(failing, root, session(), instructions);
  assert.equal(failure.id, first.id);
  assert.equal(failure.state, "unavailable");
  assert.equal(
    failure.reason,
    "The store send outcome is unverified: coordination-kit msg send failed: store locked",
  );
  assert.equal(
    failure.nextAction,
    `Check coordination-kit msg show ${first.id} with the canonical coordinator root before any retry`,
  );
});

test("instructions CLI writes orientation only and never launches or messages", async (t) => {
  const { ck, root, state } = startupFixture(t);
  // The reviewer's app instructions and then its role instructions follow its facts verbatim.
  const appDocument = "# Reporting\n\nShare each fixture report.\n";
  const document = "# Reviewer\n\nReview each fixture release.\n";
  mkdirSync(join(root, "docs/roles"), { recursive: true });
  writeFileSync(join(root, "docs/roles/reporting.md"), appDocument);
  writeFileSync(join(root, "docs/roles/reviewer.md"), document);
  state.appInstructions = { reporting: join(root, "docs/roles/reporting.md") };
  state.roles[1]!.instructions = join(root, "docs/roles/reviewer.md");
  state.handoffs = {
    "ho-1": { state: "preparing", to: "claude", roles: ["coordinator", "reporting/reviewer"] },
  };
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
    ["instructions", "--root", root, "--handoff", "ho-1"],
  );
  assert.equal(output.schema, 3);
  assert.deepEqual(
    output.sessions.map(({ state }: Session) => state),
    ["missing", "missing"],
  );
  assert.equal(output.sessions[0].cwd, root);
  assert.equal(output.sessions[1].cwd, join(dirname(root), "reporting"));
  assert.equal(Object.hasOwn(output.sessions[1], "worktree"), false);
  const read = (session: Session) => readFileSync(session.instructions!.path, "utf8");
  const [coordinator, reviewer] = output.sessions.map(read);
  assert.match(coordinator, /^Role coordinator on claude,/m);
  const command = cliCommand(installedMessaging(root).cli!, root);
  const dir = dirname(root);
  const expected = [
    "Startup orientation. Follow the registered scope; keep pending questions, WIP and holds.",
    `Role reporting/reviewer on claude, conversation ${target}, registry revision 14.`,
    `CLI: ${command}`,
    "State: git worktree list, work list and status reporting/reviewer.",
    `Working directory: ${dir}/reporting`,
    "Keep the handoff hold.",
    "",
    "## App instructions: docs/roles/reporting.md",
    "",
    appDocument,
    "## Role instructions: docs/roles/reviewer.md",
    "",
    document,
  ].join("\n");
  assert.equal(reviewer, expected);
  assert.doesNotMatch(coordinator, /instructions:/);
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
    state.handoffs = { "ho-1": { state: "preparing", to: "codex", roles: ["coordinator"] } };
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
    const args = ["--root", root, "coordinator", ...(mode === "held" ? ["--handoff", "ho-1"] : [])];
    await launch(ports, args);
    const sent = calls.filter((args) => args.includes("msg"));
    const shouldSend = mode === "normal" || mode === "delayed";
    assert.equal(sent.length, shouldSend ? 1 : 0);
    assert.equal(output.sessions[0].orientation.state, shouldSend ? "sent" : "not-sent");
    assert.equal(waits, { delayed: 2, unverified: 8, "changed-during-wait": 1 }[mode] ?? 0);
    const created = calls.find((args) => args.includes("new-session"));
    if (created) {
      const selected = output.sessions[0];
      const held = mode === "held";
      assert.equal(created.at(-1).includes("session-instructions"), held);
      assert.equal(selected.initialPrompt, held ? "requested" : undefined);
      if (held) {
        assert.ok(
          created
            .at(-1)
            .endsWith(quote(handoffLaunchPrompt(root, selected, "ho-1", selected.instructions))),
        );
      }
      assert.equal(created[created.indexOf("-n") + 1], "coordinator");
    }
  });
}

test("an existing live handoff target is preserved without another initial prompt or inbox send", async (t) => {
  const { ck, root, state } = startupFixture(t);
  state.roles[0]!.harness = "claude";
  state.handoffs = { "ho-1": { state: "preparing", to: "codex", roles: ["coordinator"] } };
  const native = { ...frontend, cwd: root };
  const current = { ...pane, frontends: [native] };
  let output: any;
  await launch(
    {
      ck: sendingKit(ck, () => assert.fail("held target was messaged")),
      processes: () => [native],
      panes: () => [current],
      tmux: () => assert.fail("existing target was touched"),
      output: (text) => (output = JSON.parse(text)),
    },
    ["--root", root, "coordinator", "--handoff", "ho-1"],
  );
  assert.equal(output.sessions[0].action, "preserved");
  assert.equal(output.sessions[0].initialPrompt, undefined);
  assert.equal(output.sessions[0].orientation.state, "not-sent");
});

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
  assert.match(output.sessions[0].orientation.nextAction, /instructions --send coordinator/);
  assert.deepEqual(messages, []);
  visible = true;
  ports.tmux = () => assert.fail("live completion mutated tmux");
  await launch(ports, selection);
  assert.deepEqual(messages, []);
  assert.equal(await main(ports, ["instructions", "--send", ...selection]), 0);
  const first = output.sessions[0].orientation;
  assert.equal(first.state, "sent");
  assert.equal(first.wake, "accepted");
  assert.equal(first.handling, "unverified");
  await main(ports, ["instructions", "--send", ...selection]);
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
  test(`explicit instructions send preserves unavailable or protected owner: ${mode}`, async (t) => {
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
      tmux: () => assert.fail("instructions send touched tmux"),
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
            session.roleCheck.problems.map(({ code, subject }: any) => [subject, code]),
            [["coordinator", "codex-socket-unavailable"]],
          );
        }
      },
    };
    assert.equal(await main(ports, ["instructions", "--send", "--root", root, "coordinator"]), 1);
    if (mode === "role-check") {
      assert.deepEqual((ck as { checks?: string[][] }).checks, [["coordinator"]]);
    }
  });
}

test("Claude instructions send reaches a verified live Claude session", async (t) => {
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
    tmux: () => assert.fail("instructions send touched tmux"),
    output: (text) => {
      output = JSON.parse(text);
    },
  };
  const send = ["instructions", "--send", "--root", root, "coordinator"];
  assert.equal(await main(ports, send), 0);
  assert.equal(output.sessions[0].harness, "claude");
  assert.equal(output.sessions[0].orientation.state, "sent");
  assert.equal(messages.length, 1);
  // A failed send leaves the outcome unverified, which exits 1 like an unsent orientation.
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

test("Claude instructions send needs Remote Control only when harnesses.claude.remoteControl is on", async (t) => {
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
      tmuxSessionSuffix: "fixture",
      claude: { mode: "auto", remoteControl },
      codex: { mode: "auto" },
      mistral: { mode: "auto" },
      deliveryManaged: false,
      deliveryNotify: [],
    }),
    processes: () => [claude],
    panes: () => [
      { ...pane, session: "claude-fixture", harness: "claude", id: target, frontends: [claude] },
    ],
    tmux: () => assert.fail("instructions send touched tmux"),
    output: (text) => {
      output = JSON.parse(text);
    },
  });
  const send = ["instructions", "--send", "--root", root, "coordinator"];
  assert.equal(await main(ports(false), send), 0);
  assert.equal(output.sessions[0].orientation.state, "sent");
  assert.deepEqual(output.problems, []);
  assert.equal(await main(ports(true), send), 1);
  assert.equal(output.sessions[0].orientation.state, "not-sent");
  assert.deepEqual(output.problems, [
    {
      code: "remote-configuration-mismatch",
      message: "coordinator: live frontend lacks matching remote configuration; preserved",
      subject: "coordinator",
    },
  ]);
});

test("status reports a live frontend outside the configured mode and preserves it", async (t) => {
  const { ck, root } = startupFixture(t);
  let report: any;
  const status = async (mode: LaunchMode | null) => {
    const owner = { ...frontend, cwd: root, mode };
    await main(
      {
        ck,
        processes: () => [owner],
        panes: () => [{ ...pane, frontends: [owner] }],
        tmux: () => assert.fail("status must leave tmux untouched"),
        output: (text) => (report = JSON.parse(text)),
      },
      ["status", "--root", root, "coordinator"],
    );
    assert.equal(report.sessions[0].state, "live");
    for (const field of ["missingMarkers", "remoteRequested", "requestedMode"]) {
      assert.equal(field in report.sessions[0], false, field);
    }
    return report.problems.filter(({ code }: { code: string }) => code === "mode-mismatch");
  };
  assert.deepEqual(await status("auto"), []);
  for (const mode of ["bypass", null] as const) {
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await status(mode), [
      {
        code: "mode-mismatch",
        message: "coordinator: live frontend does not run in the configured auto mode; preserved",
        subject: "coordinator",
      },
    ]);
  }
});

test("send flag cannot add messaging to other commands", async () => {
  await assert.rejects(main({}, ["check", "--send"]), /Unknown option --send for check/);
  await assert.rejects(
    main({}, ["instructions", "coordinator", "--send", "--handoff", "ho-1"]),
    /cannot be combined/,
  );
});

test("--handoff is accepted only by status, instructions and start, and needs an ID", async () => {
  for (const command of ["check", "stop"]) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(
      main({}, [command, "--handoff", "ho-1"]),
      new RegExp(`Unknown option --handoff for ${command}`),
    );
  }
  await assert.rejects(main({}, ["instructions", "--handoff="]), /--handoff needs an ID/);
  await assert.rejects(
    main({}, ["start", "--all", "--handoff", "ho-1"]),
    /--all and --handoff cannot be combined/,
  );
});

test("help comes from the command table without inspecting the workspace", async () => {
  let output: any;
  const ports: Ports = { output: (value) => (output = value) };
  await main(ports, ["--help", "--root", "/nonexistent-coordinator"]);
  assert.match(output, /Commands:\n {2}check \[ADDRESS\.\.\.\]/);
  assert.match(output, /\n {2}--version \[--json\] +Print the version/);
  for (const command of ["status", "instructions", "start", "stop"]) {
    assert.match(output, new RegExp(`\\n  ${command}\\b`));
  }
  assert.doesNotMatch(output, /--send/);
  await main(ports, ["instructions", "-h", "--root", "/nonexistent-coordinator"]);
  assert.match(output, /Usage: workspace-kit instructions ADDRESS\.\.\. \[options\]/);
  assert.match(output, /--send/);
  assert.match(output, /--handoff ID/);
  assert.doesNotMatch(output, /--new|--all/);
  await main(ports, ["check", "--help"]);
  assert.match(output, /Usage: workspace-kit check \[ADDRESS\.\.\.\] \[options\]/);
  assert.doesNotMatch(output, /--send|--new|--handoff|--all/);
  assert.match(output, /--root DIR/);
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
    ["vibe", "--resume", id, "--approval-policy", "smart-approve", ""].join("\0"),
  );
  symlinkSync("/repo", join(dir, "42/cwd"));
  assert.deepEqual(processes(dir, null), [
    {
      pid: 42,
      ppid: 41,
      harness: "mistral",
      id,
      mode: "auto",
      remoteRequested: false,
      cwd: "/repo",
      startTime: "98765",
    },
  ]);
});

test("fresh Vibe handoff accepts only the auto-joined exact target revision", async (t) => {
  const { ck, root, state } = startupFixture(t);
  state.handoffs = { "ho-1": { state: "preparing", to: "mistral", roles: ["coordinator"] } };
  const revision = state.revision;
  let currentPane: Pane | undefined;
  let currentFrontend: ProcessInfo | undefined;
  let report: any;
  await launch(
    {
      ck,
      processes: () => (currentFrontend ? [currentFrontend] : []),
      panes: () => (currentPane ? [currentPane] : []),
      tmux: (args) => {
        if (args[0] !== "new-session") {
          return "";
        }
        const command = args.at(-1)!;
        const targetId = /'--session-id' '([^']+)'/.exec(command)?.[1];
        assert.ok(targetId);
        assert.match(command, /WORKSPACE_KIT_MISTRAL_ROLE=coordinator/);
        assert.match(command, /COORDINATION_KIT_ROOT=/);
        assert.match(command, /'-u' 'VIBE_SESSION'/);
        assert.match(command, /@session-role/);
        assert.match(command, /session_start hook joins the target/);
        assert.match(command, /Prepare handoff ho-1 as target role coordinator/);
        state.roles[0]!.conversations.mistral = targetId;
        state.roles[0]!.mistralSession = {
          nativeId: targetId,
          cwd: root,
          pid: 42,
          startTime: "1234",
        };
        state.revision++;
        currentFrontend = {
          harness: "mistral",
          id: targetId,
          pid: 42,
          startTime: "1234",
          cwd: root,
          mode: "auto",
        };
        currentPane = {
          pane: "%1",
          session: "mistral-fixture",
          name: "coordinator",
          role: "coordinator",
          harness: "mistral",
          id: targetId,
          marker: marker(revision, "coordinator", "mistral", targetId),
          frontends: [currentFrontend],
        };
        return "%1";
      },
      startupWait: async () => {},
      output: (text) => (report = JSON.parse(text)),
    },
    ["--new", "--handoff", "ho-1", "--root", root, "coordinator"],
  );
  const result = report.sessions[0];
  assert.equal(result.registered, true);
  assert.equal(result.observedState, "live");
  assert.equal(result.orientation.state, "not-sent");
  assert.equal(result.initialPrompt, "requested");
  const prompt = handoffLaunchPrompt(root, result, "ho-1", result.instructions);
  assert.match(prompt, /session_start hook joins the target/);
  assert.doesNotMatch(prompt, /role join coordinator/);
  assert.equal(state.roles[0]!.harness, "codex");
  assert.equal(result.id, state.roles[0]!.conversations.mistral);
});

test("actual tmux inventory format preserves an empty final pane title", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "empty-vibe-pane-title-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  const line = [
    String.raw`\%0`,
    "mistral-fixture",
    "coordinator",
    "1",
    "209",
    "coordinator",
    "mistral",
    id,
    "tmux",
    marker(2, "coordinator", "mistral", id),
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
    assert.equal(observed?.id, id);
    assert.deepEqual(observed?.frontends, []);
  } finally {
    vi.unstubAllEnvs();
  }
});

test("Mistral launch retains the observed native proof failure", async (t) => {
  const { ck, root, state } = startupFixture(t);
  const role = state.roles[0]!;
  role.harness = "mistral";
  role.conversations.mistral = id;
  const process: ProcessInfo = {
    ...frontend,
    harness: "mistral",
    id,
    cwd: root,
    startTime: "1000",
  };
  const managedPane: Pane = {
    ...pane,
    session: "mistral-fixture",
    harness: "mistral",
    marker: marker(state.revision, role.address, "mistral", id),
    frontends: [process],
  };
  let started = false;
  let output: any;
  await launch(
    {
      ck,
      tmux: (args) => {
        if (args[0] === "new-session") {
          started = true;
          return "%1";
        }
        return "";
      },
      processes: () => (started ? [process] : []),
      panes: () => (started ? [managedPane] : []),
      startupWait: async () => {},
      output: (text) => (output = JSON.parse(text)),
    },
    ["--root", root, "coordinator"],
  );
  assert.equal(output.sessions[0].observedState, "blocked");
  assert.equal(
    output.sessions[0].reason,
    "Vibe native session identity is unverified; preserve it",
  );
  assert.equal(output.sessions[0].orientation.state, "not-sent");
});
