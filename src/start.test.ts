import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import { normaliseRoleList } from "./coordination-cli.ts";
import { assertNotifyAddresses, workspaceDk } from "./delivery-runner.ts";
import {
  assertHarness,
  classifyPane,
  confirmChannelPrompts,
  main,
  parseStartArgs,
  reconcileRunner,
  selectRoles,
  usage,
} from "./start.ts";
import {
  coordinationKit,
  failingRoleCheck,
  type FixtureState,
  roleEntry,
} from "./testing/coordination-kit.ts";
import { gitRepository, type RepositoryState } from "./testing/git.ts";
import type { Env, Ports, Request, Session, Tmux } from "./types.ts";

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
    runner_lock_held: false,
    loop_lock_held: false,
    identity: null,
  },
};
const runner = {
  status: "running",
  runner_lock_held: true,
  loop_lock_held: true,
  identity: { pid: 5151 },
  identity_status: "current",
};
const running = { runner };
const receipt = { schema: 1, started: true, method: "spawn", pid: 5151 };

// A workspace at a scratch root, which also holds the Coordination Kit state. Every role's
// worktree exists unless `worktrees` says otherwise.
function workspacePorts(t: TestContext, state: FixtureState, worktrees?: RepositoryState) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "workspace-kit-start-")));
  t.onTestFinished(() => rmSync(root, { recursive: true }));
  const registered = Object.fromEntries(
    (state.roles ?? []).map(({ worktree }) => [worktree, null] as const),
  );
  return {
    root,
    ck: coordinationKit({ ...state, stateDir: root }),
    worktrees: gitRepository(worktrees ?? { worktrees: registered }),
  };
}

function runnerPorts(replies: unknown[]) {
  const calls: { args: string[]; env: Env | undefined }[] = [];
  return {
    calls,
    socket: "/desktop/socket",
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
    { ...runner, identity_status: "unattested" },
    { ...runner, identity_status: "stale", runner_lock_held: false },
    { ...runner, loop_lock_held: false },
    { ...stopped.runner, loop_lock_held: undefined },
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
  "a missing runner starts once through Delivery Kit with notify, configured SSH " +
    "and without native identity",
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
        ["start", ...atRoot, "--notify", "games-workspace"],
        ["status", ...atRoot],
      ],
    );
    for (const { env } of ports.calls) {
      assert.deepEqual(env, { PATH: "/bin", SSH_AUTH_SOCK: "/desktop/socket" });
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
    [receipt, { apps: [] }, /did not describe the runner/],
    [receipt, { runner: { ...runner, identity: { pid: 5152 } } }, /PID differs/],
    [receipt, { runner: { ...runner, loop_lock_held: false } }, /loop lock/],
    [receipt, { runner: { ...runner, identity_status: "unattested" } }, /identity is not current/],
  ];
  for (const [startReceipt, status, reason] of scenarios) {
    const ports = runnerPorts([stopped, startReceipt, status]);
    const result = reconcileRunner(ports, root, notify);
    assert.equal(result.action, "blocked");
    assert.match(String(result.reason), reason);
    assert.ok(ports.calls.length <= 3, "startup must never retry on ambiguity");
  }
});

test(
  "an unscoped start manages the one runner with the configured SSH agent, " +
    "and start ADDRESS leaves it alone",
  async (t) => {
    const state = {
      revision: 4,
      roles: [
        roleEntry("maintainer", {
          app: "sample",
          conversations: { codex: codexId },
        }),
        roleEntry("external", {
          app: "other",
          conversations: { codex: codexId },
        }),
      ],
    };
    for (const [mode, socket, selectedRole] of [
      ["checkout", undefined],
      ["inherit", "/caller/socket"],
      ["desktop", "/desktop/socket"],
      ["checkout", undefined, "maintainer"],
    ]) {
      const ports = runnerPorts([stopped, receipt, running]);
      const output: string[] = [];
      const workspace = workspacePorts(t, state);
      // eslint-disable-next-line no-await-in-loop
      const code = await main(
        {
          ...ports,
          ...workspace,
          readFile: () =>
            JSON.stringify({
              schema: 2,
              delivery: { managed: true, notify: ["sample"], sshAgent: mode },
            }),
          launchSessions: async (_ports, request) => {
            const [role] = request.addresses;
            if (selectedRole) {
              assert.equal(role, selectedRole);
            }
            assert.equal(request.command, "start");
            assert.equal(request.root, workspace.root);
            assert.equal(request.noBrief, false);
            return [
              {
                role,
                state: role === "maintainer" ? "blocked" : "live",
              },
            ] as Session[];
          },
          output: (text) => output.push(text),
        },
        ["--root", workspace.root, ...(selectedRole ? [selectedRole] : [])],
      );
      assert.equal(code, 1, "blocked session remains visible");
      if (selectedRole) {
        assert.deepEqual(ports.calls, []);
        assert.equal(JSON.parse(output[0]!).runner, null);
        continue;
      }
      assert.deepEqual(
        ports.calls.map(({ args }) => args),
        [
          ["status", "--root", workspace.root],
          ["start", "--root", workspace.root, "--notify", "sample"],
          ["status", "--root", workspace.root],
        ],
      );
      for (const { env } of ports.calls) {
        assert.deepEqual(env, {
          PATH: "/bin",
          ...(socket === undefined ? {} : { SSH_AUTH_SOCK: socket }),
        });
      }
      assert.deepEqual(JSON.parse(output[0]!).runner, {
        pid: 5151,
        action: "started",
      });
    }
  },
);

test("start takes positional addresses and rejects removed forms", () => {
  assert.deepEqual(parseStartArgs(["a", "b", "a", "--no-brief"]).roles, ["a", "b"]);
  for (const flag of ["--force-rebind", "--role", "--held"]) {
    assert.throws(() => parseStartArgs([flag]), /Unknown option/);
  }
  assert.doesNotMatch(usage, /--force-rebind|--role|--held/);
});

const claudeId = "12345678-1234-1234-1234-123456789abc";
const codexId = "abcdefab-1234-1234-1234-123456789abc";
const reportingRole = (role: string, harness: string) =>
  roleEntry(`reporting/${role}`, {
    app: "reporting",
    role,
    harness,
    conversations: { claude: claudeId, codex: codexId },
    worktree: `/reporting/.worktrees/${role}`,
    cwd: "/reporting",
  });
const roleState = {
  revision: 3,
  roles: [
    roleEntry("coordinator", {
      harness: "claude",
      conversations: { claude: "c0000000-0000-0000-0000-000000000000" },
    }),
    reportingRole("operator", "claude"),
    reportingRole("reviewer", "codex"),
  ],
};
const roleList = normaliseRoleList({
  ...roleState,
  apps: [
    { app: "coordinator", path: "/", short: "coordinator" },
    { app: "reporting", path: "/reporting", short: "reporting" },
  ],
  root: "/",
  stateDir: "/.coordination-kit",
  codexControlSocket: null,
});
const dialog = (option = "❯ 1. I am using this for local development") =>
  [
    " WARNING: Loading development channels",
    "",
    " --dangerously-load-development-channels is for local channel development only.",
    "",
    " Channels: server:fixture-monitor",
    "",
    ` ${option}`,
    "   2. Exit",
    "",
    " Enter to confirm · Esc to cancel",
  ].join("\n");

test("addresses select roles, an app selects all of its roles, unknown ones fail", () => {
  assert.deepEqual(selectRoles(roleList, []), [
    "coordinator",
    "reporting/operator",
    "reporting/reviewer",
  ]);
  assert.deepEqual(selectRoles(roleList, ["reporting/operator", "reporting/operator"]), [
    "reporting/operator",
  ]);
  assert.deepEqual(selectRoles(roleList, ["coordinator"]), ["coordinator"]);
  assert.deepEqual(selectRoles(roleList, ["reporting", "reporting/operator"]), [
    "reporting/operator",
    "reporting/reviewer",
  ]);
  assert.throws(() => selectRoles(roleList, ["nope"]), /Unknown ADDRESS nope/);
});

test("a harness assertion reports only roles bound to a different harness", () => {
  assert.doesNotThrow(() =>
    assertHarness(roleList, undefined, ["reporting/reviewer", "reporting/operator"]),
  );
  assert.doesNotThrow(() =>
    assertHarness(roleList, "claude", ["coordinator", "reporting/operator"]),
  );
  assert.throws(
    () => assertHarness(roleList, "claude", ["reporting/reviewer", "reporting/operator"]),
    (error: Error) =>
      /reporting\/reviewer \(codex\)/.test(error.message) &&
      !/reporting\/operator/.test(error.message) &&
      /complete a handoff/i.test(error.message),
  );
});

const channel = "fixture-monitor";
const classifyDeliveryChannel = (text: string) => classifyPane(text, channel);

test("only the exact highlighted channel dialog is confirmable", () => {
  assert.equal(classifyDeliveryChannel(dialog()), "channels");
  assert.equal(
    classifyDeliveryChannel(dialog("  1. I am using this for local development")),
    "other-prompt",
  );
  assert.equal(
    classifyDeliveryChannel(dialog().replace("fixture-monitor", "other")),
    "other-prompt",
  );
  assert.equal(classifyDeliveryChannel(`${dialog()}\n> draft text`), "other-prompt");
  assert.equal(
    classifyDeliveryChannel("Do you trust the files in this folder?\n❯ 1. Yes\n  2. No"),
    "trust",
  );
  assert.equal(
    classifyDeliveryChannel(
      "WARNING: Claude Code running in Bypass Permissions mode\n❯ 1. No, exit\n  2. Yes, I accept",
    ),
    "other-prompt",
  );
  assert.equal(classifyDeliveryChannel("Welcome back\n"), "none");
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
    { role: "a", pane: "%1", channel },
    { role: "b", pane: "%2", channel },
    { role: "c", pane: "%3", channel },
  ]);
  assert.deepEqual(sent, [["send-keys", "-t", "%1", "Enter"]]);
  const byRole = Object.fromEntries(results.map((r) => [r.role, r]));
  assert.equal(byRole.a?.result, "channel prompt confirmed");
  assert.match(String(byRole.b?.blocked), /Directory-trust/);
  assert.match(String(byRole.c?.blocked), /not observed/);
});

test("start refuses a harness mismatch before touching sessions or runners", async (t) => {
  const touched: string[] = [];
  const ports = {
    ...workspacePorts(t, roleState),
    readFile: () => JSON.stringify({ schema: 2 }),
    launchSessions: async () => {
      touched.push("sessions");
      return [];
    },
    dk: () => {
      touched.push("dk");
      return { status: 1 };
    },
  };
  await assert.rejects(
    main(ports, ["--root", ports.root, "--harness", "claude"]),
    /complete a handoff/i,
  );
  assert.deepEqual(touched, []);
});

test("held preparation launches another harness without runners or wakes", async (t) => {
  const requests: Request[] = [];
  const ports = workspacePorts(t, roleState);
  const result = await main(
    {
      ...ports,
      readFile: () => JSON.stringify({ schema: 2, delivery: { managed: true } }),
      dk: () => assert.fail("held preparation contacted a runner"),
      launchSessions: async (_ports, request) => {
        requests.push(request);
        return [{ role: request.addresses[0], state: "live" }] as Session[];
      },
      output: () => {},
    },
    ["--root", ports.root, "--harness", "claude", "--no-brief", "--new"],
  );
  assert.equal(result, 0);
  assert.equal(requests.length > 0, true);
  for (const request of requests) {
    assert.equal(request.harness, "claude");
    assert.equal(request.noBrief, true);
    assert.equal(request.newConversation, true);
  }
  assert.equal(
    ports.ck.calls.some(({ args }) => args[1] === "resume"),
    false,
  );
  assert.equal(
    ports.ck.calls.some(({ args }) => args.join(" ").startsWith("role check")),
    false,
    "held preparation skips the role check",
  );
});

test("start reports the fresh conversation of an unregistered handoff target", async (t) => {
  const ports = workspacePorts(t, roleState);
  const conversation = "0f0e0d0c-0b0a-4908-8706-050403020100";
  // No pane, so start does not wait for a channel prompt.
  const output: string[] = [];
  const result = await main(
    {
      ...ports,
      readFile: () => JSON.stringify({ schema: 2 }),
      launchSessions: async (_ports, request) => {
        return [
          {
            role: request.addresses[0],
            harness: "claude",
            id: conversation,
            registered: false,
            state: "missing",
            observedState: "unverified",
            action: "launch-requested",
          },
        ] as Session[];
      },
      output: (text) => output.push(text),
    },
    ["--root", ports.root, "--harness", "claude", "--no-brief", "--new", "coordinator"],
  );
  assert.equal(result, 0);
  assert.deepEqual(JSON.parse(output[0]!).sessions, [
    {
      role: "coordinator",
      harness: "claude",
      state: "unverified",
      action: "launch-requested",
      conversation,
      registered: false,
    },
  ]);
});

test("start launches only roles whose role check passes, one check per role", async (t) => {
  const ports = workspacePorts(t, roleState);
  const ck = failingRoleCheck(ports.ck, ["reporting/operator"]);
  const launched: (string | undefined)[] = [];
  const output: string[] = [];
  const code = await main(
    {
      ...ports,
      ck,
      readFile: () => JSON.stringify({ schema: 2 }),
      launchSessions: async (_ports, request) => {
        launched.push(request.addresses[0]);
        return [{ role: request.addresses[0], state: "live" }] as Session[];
      },
      output: (text) => output.push(text),
    },
    ["--root", ports.root, "coordinator", "reporting/operator"],
  );
  assert.equal(code, 1);
  assert.deepEqual(ck.checks, [["coordinator"], ["reporting/operator"]]);
  assert.deepEqual(launched, ["coordinator"]);
  assert.deepEqual(JSON.parse(output[0]!).sessions, [
    { role: "coordinator", state: "live" },
    {
      role: "reporting/operator",
      state: "blocked",
      reason: "coordination-kit role check failed",
      roleCheck: {
        ok: false,
        revision: 1,
        roles: [
          {
            address: "reporting/operator",
            harness: "codex",
            conversation: "reporting/operator",
            bound: true,
            exists: null,
            socket: false,
            ok: false,
            problem: "socket-unavailable",
          },
        ],
      },
    },
  ]);
});

test("an unscoped start skips unbound roles and a selected one is blocked", async (t) => {
  const state = {
    ...roleState,
    roles: [...roleState.roles, roleEntry("unbound", { harness: "codex", conversations: {} })],
  };
  const launched: (string | undefined)[] = [];
  const output: string[] = [];
  const ports = {
    ...workspacePorts(t, state),
    readFile: () => JSON.stringify({ schema: 2 }),
    launchSessions: async (_ports: Ports, request: Request) => {
      launched.push(request.addresses[0]);
      if (request.addresses[0] === "unbound") {
        throw new Error("unbound: no registered codex conversation");
      }
      return [{ role: request.addresses[0], state: "live" }] as Session[];
    },
    output: (text: string) => output.push(text),
  };
  assert.equal(await main(ports, ["--root", ports.root]), 0);
  assert.equal(launched.includes("unbound"), false);
  assert.deepEqual(
    JSON.parse(output[0]!).sessions.find(({ role }: { role: string }) => role === "unbound"),
    { role: "unbound", harness: "codex", state: "unbound", action: "none" },
  );
  assert.equal(await main(ports, ["--root", ports.root, "unbound"]), 1);
  assert.equal(JSON.parse(output[1]!).sessions[0].state, "blocked");
});

test("start rejects an old workspace-kit.json before reconciling sessions or runners", async (t) => {
  const workspace = workspacePorts(t, roleState);
  await assert.rejects(
    main(
      {
        ...workspace,
        dk: () => assert.fail("start contacted Delivery Kit with invalid metadata"),
        readFile: () => JSON.stringify({ deliveryStartup: { reporting: "coordinator" } }),
        launchSessions: () => assert.fail("start used invalid metadata"),
      },
      ["--root", workspace.root],
    ),
    /schema must be 2/,
  );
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
  assert.deepEqual(JSON.parse(String(result.stdout)), ["status", "--root", dir]);
});

test("delivery.notify entries must be role addresses or apps", () => {
  assertNotifyAddresses(roleList, ["coordinator", "reporting"]);
  assert.throws(
    () => assertNotifyAddresses(roleList, ["nobody"]),
    /Unknown address in delivery.notify: nobody/,
  );
});

test("start passes the role list revision on and a scoped start leaves the runner alone", async (t) => {
  const ports = workspacePorts(t, roleState);
  const revisions: (number | undefined)[] = [];
  const result = await main(
    {
      ...ports,
      readFile: () => JSON.stringify({ schema: 2, delivery: { managed: true } }),
      dk: () => assert.fail("a scoped start contacted the runner"),
      launchSessions: async ({ ck }, request, revision) => {
        assert.equal(ck, ports.ck);
        revisions.push(revision);
        return [{ role: request.addresses[0], state: "live" }] as Session[];
      },
      output: () => {},
    },
    ["--root", ports.root, "coordinator"],
  );
  assert.equal(result, 0);
  assert.deepEqual(revisions, [3]);
  assert.deepEqual(
    ports.ck.calls.map(({ args, root }) => [root, ...args]),
    [
      [ports.root, "role", "list"],
      [ports.root, "wake", "status"],
      [ports.root, "role", "check", "coordinator"],
    ],
  );
});

test("start creates a missing role worktree before the role check and the launch", async (t) => {
  const log: string[] = [];
  const ports = workspacePorts(t, roleState, {
    worktrees: { "/workspace": null, "/reporting/.worktrees/reviewer": "refs/heads/reviewer" },
    branches: ["main", "reviewer", "operator"],
  });
  const git = ports.worktrees.git;
  const ck = ports.ck;
  const output: string[] = [];
  const code = await main(
    {
      ...ports,
      ck: (root, args, env) => {
        log.push(`ck ${args.join(" ")}`);
        return ck(root, args, env);
      },
      worktrees: {
        ...ports.worktrees,
        git: (args) => {
          log.push(`git ${args.slice(2).join(" ")}`);
          return git(args);
        },
      },
      readFile: () => JSON.stringify({ schema: 2 }),
      launchSessions: async (_ports, request) => {
        log.push(`launch ${request.addresses[0]}`);
        return [{ role: request.addresses[0], state: "live" }] as Session[];
      },
      output: (text) => output.push(text),
    },
    ["--root", ports.root, "reporting/operator"],
  );
  assert.equal(code, 0);
  assert.deepEqual(log.slice(1), [
    "ck wake status",
    "git worktree list --porcelain -z",
    "git show-ref --verify --quiet refs/heads/operator",
    "git worktree add /reporting/.worktrees/operator operator",
    "ck role check reporting/operator",
    "launch reporting/operator",
  ]);
  assert.deepEqual(JSON.parse(output[0]!).sessions, [
    {
      role: "reporting/operator",
      state: "live",
      worktree: {
        action: "created",
        path: "/reporting/.worktrees/operator",
        branch: "operator",
      },
    },
  ]);
});

test("start blocks a role whose worktree it cannot create and launches the others", async (t) => {
  const launched: (string | undefined)[] = [];
  const output: string[] = [];
  const ports = workspacePorts(t, roleState, {
    worktrees: { "/workspace": null, "/elsewhere": "refs/heads/operator" },
    branches: ["main", "operator"],
    paths: ["/reporting/.worktrees/reviewer"],
  });
  const code = await main(
    {
      ...ports,
      readFile: () => JSON.stringify({ schema: 2 }),
      launchSessions: async (_ports, request) => {
        launched.push(request.addresses[0]);
        return [{ role: request.addresses[0], state: "live" }] as Session[];
      },
      output: (text) => output.push(text),
    },
    ["--root", ports.root],
  );
  assert.equal(code, 1);
  assert.deepEqual(launched, ["coordinator"]);
  assert.deepEqual(JSON.parse(output[0]!).sessions.slice(1), [
    {
      role: "reporting/operator",
      state: "blocked",
      reason: "branch operator is checked out at /elsewhere",
    },
    {
      role: "reporting/reviewer",
      state: "blocked",
      reason: "/reporting/.worktrees/reviewer exists but is not a worktree of /reporting",
    },
  ]);
  assert.equal(
    ports.ck.calls.some(({ args }) => args.join(" ") === "role check reporting/operator"),
    false,
  );
});

test("start names each Codex thread it launches or keeps, and a failure only adds a problem", async (t) => {
  const socket = "/run/codex/control.sock";
  const state = { ...roleState, codexControlSocket: socket };
  const named: string[][] = [];
  const naming: { failure?: Error } = {};
  const output: string[] = [];
  const ports = {
    ...workspacePorts(t, state),
    readFile: () => JSON.stringify({ schema: 2 }),
    launchSessions: async (_ports: Ports, request: Request) => {
      const role = String(request.addresses[0]);
      const codex = role === "reporting/reviewer";
      return [
        {
          role,
          harness: codex ? "codex" : "claude",
          id: codex ? codexId : claudeId,
          name: codex ? "reporting-reviewer" : "reporting-operator",
          state: codex ? "live" : "missing",
          action: codex ? "preserved" : "launch-requested",
        },
      ] as Session[];
    },
    codexThreadName: async (...args: string[]) => {
      named.push(args);
      if (naming.failure) {
        throw naming.failure;
      }
      return "set" as const;
    },
    output: (text: string) => output.push(text),
  };
  const args = ["--root", ports.root, "reporting"];
  assert.equal(await main(ports, args), 0);
  assert.deepEqual(named, [[socket, codexId, "reporting-reviewer"]]);
  const report = JSON.parse(output[0]!);
  assert.deepEqual(
    report.sessions.map(({ nameStatus, role }: { nameStatus?: string; role: string }) => [
      role,
      nameStatus,
    ]),
    [
      ["reporting/operator", undefined],
      ["reporting/reviewer", "set"],
    ],
  );
  assert.deepEqual(report.problems, []);

  naming.failure = new Error("no answer from the Codex control socket within 15000 ms");
  assert.equal(await main(ports, args), 1);
  const failed = JSON.parse(output[1]!);
  assert.deepEqual(failed.sessions[1], {
    role: "reporting/reviewer",
    harness: "codex",
    state: "live",
    action: "preserved",
    nameStatus: "failed",
    nameReason: "no answer from the Codex control socket within 15000 ms",
  });
  assert.deepEqual(failed.problems, [
    "reporting/reviewer: Codex thread name not set: " +
      "no answer from the Codex control socket within 15000 ms",
  ]);
});
