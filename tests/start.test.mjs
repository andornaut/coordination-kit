import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normaliseRoleList } from "../scripts/coordination-cli.mjs";
import {
  assertHarness,
  classifyPane,
  confirmChannelPrompts,
  main,
  parseStartArgs,
  reconcileRunner,
  selectRoles,
  usage,
} from "../scripts/start.mjs";
import {
  listDeliveryApps,
  managedRunnerApps,
} from "../scripts/delivery-runner.mjs";
import {
  coordinationKit,
  deliveryKitStatus,
  failingRoleCheck,
  roleEntry,
} from "./fixtures/coordination-kit.mjs";

const app = "sample";
const root = "/workspace";
const nativeEnv = {
  CLAUDE_CODE_SESSION_ID: "fixture-claude",
  CODEX_THREAD_ID: "fixture-codex",
};
const stopped = {
  appId: app,
  status: "not running",
  runner_lock_held: false,
  loop_lock_held: false,
  identity: null,
};
const running = {
  appId: app,
  status: "running",
  runner_lock_held: true,
  loop_lock_held: true,
  identity: { pid: 5151 },
  identity_status: "current",
};
const receipt = {
  schema: 1,
  appId: app,
  method: "spawn",
  pid: 5151,
  status: { running: true },
};

// A workspace at "/" with Delivery Kit apps and a scratch state directory.
function workspacePorts(t, apps, state) {
  const stateDir = mkdtempSync(join(tmpdir(), "workspace-kit-start-"));
  t.after(() => rmSync(stateDir, { recursive: true }));
  return {
    ck: coordinationKit({ ...state, stateDir }),
    workspaceDk: deliveryKitStatus(
      apps.map((app) => ({ app, path: `/${app}` })),
    ),
  };
}

function runnerPorts(replies) {
  const calls = [];
  return {
    calls,
    socket: "/desktop/socket",
    env: { ...nativeEnv, SSH_AUTH_SOCK: "/caller/socket", PATH: "/bin" },
    dk: (target, args, env) => {
      assert.equal(target, app);
      calls.push({ args, env });
      assert.ok(replies.length, `unexpected Delivery Kit call: ${args}`);
      return { status: 0, stdout: JSON.stringify(replies.shift()) };
    },
  };
}

test("startup preserves busy and idle incumbents and never invokes runner controls", () => {
  for (const idle of [true, false]) {
    const ports = runnerPorts([{ ...running, idle }]);
    assert.deepEqual(reconcileRunner(ports, root, app), {
      app,
      pid: 5151,
      action: "kept",
    });
    assert.deepEqual(
      ports.calls.map(({ args }) => args),
      [["status", app]],
    );
  }
});

test("startup refuses ambiguous lock state before spawning", () => {
  for (const status of [
    { ...running, identity: null },
    { ...running, identity_status: "unattested" },
    { ...running, identity_status: "stale", runner_lock_held: false },
    { ...running, loop_lock_held: false },
    { ...stopped, loop_lock_held: undefined },
    { ...stopped, status: "running" },
  ]) {
    const ports = runnerPorts([status]);
    assert.equal(reconcileRunner(ports, root, app).action, "blocked");
    assert.equal(ports.calls.length, 1);
  }
});

test("a missing runner starts through Delivery Kit with configured SSH and without native identity", () => {
  const ports = runnerPorts([stopped, receipt, running]);
  assert.deepEqual(reconcileRunner(ports, root, app), {
    app,
    pid: 5151,
    action: "started",
  });
  assert.deepEqual(
    ports.calls.map(({ args }) => args),
    [
      ["status", app],
      ["start", app],
      ["status", app],
    ],
  );
  for (const { env } of ports.calls)
    assert.deepEqual(env, {
      DELIVERY_KIT_ROOT: root,
      COORDINATION_KIT_ROOT: root,
      PATH: "/bin",
      SSH_AUTH_SOCK: "/desktop/socket",
    });
  assert.deepEqual(ports.env, {
    ...nativeEnv,
    SSH_AUTH_SOCK: "/caller/socket",
    PATH: "/bin",
  });
});

test("startup requires an exact receipt and the same running PID with both locks", () => {
  const scenarios = [
    [{ ...receipt, appId: "other" }, running, /exact startup receipt/],
    [receipt, { ...running, appId: "other" }, /did not identify app sample/],
    [receipt, { ...running, identity: { pid: 5152 } }, /PID differs/],
    [receipt, { ...running, loop_lock_held: false }, /loop lock/],
    [
      receipt,
      { ...running, identity_status: "unattested" },
      /identity is not current/,
    ],
  ];
  for (const [startReceipt, status, reason] of scenarios) {
    const ports = runnerPorts([stopped, startReceipt, status]);
    const result = reconcileRunner(ports, root, app);
    assert.equal(result.action, "blocked");
    assert.match(result.reason, reason);
    assert.ok(ports.calls.length <= 3, "startup must never retry on ambiguity");
  }
});

test("workspace metadata selects managed runners and SSH independently of session readiness", async (t) => {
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
    const output = [];
    const code = await main(
      {
        ...ports,
        ...workspacePorts(t, ["sample", "other"], state),
        readFile: () =>
          JSON.stringify({
            deliverySshAgent: mode,
            deliveryStartup: {
              sample: "coordinator",
              other: selectedRole ? "coordinator" : "external",
            },
          }),
        sessions: ({ output }, request) => {
          const [role] = request.addresses;
          if (selectedRole) assert.equal(role, selectedRole);
          assert.equal(request.command, "launch");
          assert.equal(request.root, "/");
          assert.equal(request.noBrief, false);
          output(
            JSON.stringify({
              sessions: [
                {
                  role,
                  state: role === "maintainer" ? "blocked" : "live",
                },
              ],
            }),
          );
        },
        output: (text) => output.push(text),
      },
      ["--root", "/", ...(selectedRole ? [selectedRole] : [])],
    );
    assert.equal(code, 1, "blocked session remains visible");
    assert.deepEqual(
      ports.calls.map(({ args }) => args),
      [
        ["status", app],
        ["start", app],
        ["status", app],
      ],
    );
    for (const { env } of ports.calls)
      assert.deepEqual(env, {
        DELIVERY_KIT_ROOT: "/",
        COORDINATION_KIT_ROOT: "/",
        PATH: "/bin",
        ...(socket === undefined ? {} : { SSH_AUTH_SOCK: socket }),
      });
    assert.deepEqual(JSON.parse(output[0]).runners, [
      { app: "sample", pid: 5151, action: "started" },
    ]);
  }
});

test("start takes positional addresses and rejects removed forms", () => {
  assert.deepEqual(parseStartArgs(["a", "b", "a", "--no-brief"]).roles, [
    "a",
    "b",
  ]);
  for (const flag of ["--force-rebind", "--role", "--held"])
    assert.throws(() => parseStartArgs([flag]), /Unknown option/);
  assert.doesNotMatch(usage, /--force-rebind|--role|--held/);
});

const claudeId = "12345678-1234-1234-1234-123456789abc";
const codexId = "abcdefab-1234-1234-1234-123456789abc";
const reportingRole = (role, harness) =>
  roleEntry(`reporting/${role}`, {
    app: "reporting",
    role,
    default: false,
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
  assert.deepEqual(
    selectRoles(roleList, ["reporting/operator", "reporting/operator"]),
    ["reporting/operator"],
  );
  assert.deepEqual(selectRoles(roleList, ["coordinator"]), ["coordinator"]);
  assert.deepEqual(selectRoles(roleList, ["reporting", "reporting/operator"]), [
    "reporting/operator",
    "reporting/reviewer",
  ]);
  assert.throws(() => selectRoles(roleList, ["nope"]), /Unknown ADDRESS nope/);
});

test("a harness assertion reports only roles bound to a different harness", () => {
  assert.doesNotThrow(() =>
    assertHarness(roleList, undefined, [
      "reporting/reviewer",
      "reporting/operator",
    ]),
  );
  assert.doesNotThrow(() =>
    assertHarness(roleList, "claude", ["coordinator", "reporting/operator"]),
  );
  assert.throws(
    () =>
      assertHarness(roleList, "claude", [
        "reporting/reviewer",
        "reporting/operator",
      ]),
    (error) =>
      /reporting\/reviewer \(codex\)/.test(error.message) &&
      !/reporting\/operator/.test(error.message) &&
      /complete a handoff/i.test(error.message),
  );
});

const channel = "fixture-monitor";
const classifyDeliveryChannel = (text) => classifyPane(text, channel);

test("only the exact highlighted channel dialog is confirmable", () => {
  assert.equal(classifyDeliveryChannel(dialog()), "channels");
  assert.equal(
    classifyDeliveryChannel(
      dialog("  1. I am using this for local development"),
    ),
    "other-prompt",
  );
  assert.equal(
    classifyDeliveryChannel(dialog().replace("fixture-monitor", "other")),
    "other-prompt",
  );
  assert.equal(
    classifyDeliveryChannel(`${dialog()}\n> draft text`),
    "other-prompt",
  );
  assert.equal(
    classifyDeliveryChannel(
      "Do you trust the files in this folder?\n❯ 1. Yes\n  2. No",
    ),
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
  return { now: () => now, sleep: async (ms) => void (now += ms) };
}

test("channel confirmation sends one Enter and never answers other prompts", async () => {
  const sent = [];
  const screens = {
    "%1": [dialog(), dialog(), "Welcome back"],
    "%2": ["Do you trust the files in this folder?\n❯ 1. Yes"],
    "%3": ["loading"],
  };
  const tmux = (args) => {
    if (args[0] === "send-keys") return void sent.push(args);
    const queue = screens[args.at(-1)];
    return queue.length > 1 ? queue.shift() : queue[0];
  };
  const results = await confirmChannelPrompts({ tmux, ...fakeClock() }, 5000, [
    { role: "a", pane: "%1", channel },
    { role: "b", pane: "%2", channel },
    { role: "c", pane: "%3", channel },
  ]);
  assert.deepEqual(sent, [["send-keys", "-t", "%1", "Enter"]]);
  const byRole = Object.fromEntries(results.map((r) => [r.role, r]));
  assert.equal(byRole.a.result, "channel prompt confirmed");
  assert.match(byRole.b.blocked, /Directory-trust/);
  assert.match(byRole.c.blocked, /not observed/);
});

test("start refuses a harness mismatch before touching sessions or runners", async (t) => {
  const touched = [];
  const ports = {
    ...workspacePorts(t, ["reporting"], roleState),
    readFile: () => "{}",
    sessions: () => touched.push("sessions"),
    dk: () => touched.push("dk"),
  };
  await assert.rejects(
    main(ports, ["--root", "/", "--harness", "claude"]),
    /complete a handoff/i,
  );
  assert.deepEqual(touched, []);
});

test("held preparation launches another harness without runners or wakes", async (t) => {
  const requests = [];
  const ports = workspacePorts(t, ["reporting"], roleState);
  const result = await main(
    {
      ...ports,
      readFile: () =>
        JSON.stringify({ deliveryStartup: { reporting: "coordinator" } }),
      dk: () => assert.fail("held preparation contacted a runner"),
      sessions: ({ output }, request) => {
        requests.push(request);
        output(
          JSON.stringify({
            sessions: [{ role: request.addresses[0], state: "live" }],
          }),
        );
      },
      output: () => {},
    },
    ["--root", "/", "--harness", "claude", "--no-brief", "--new"],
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

test("start launches only roles whose role check passes, one check per role", async (t) => {
  const ports = workspacePorts(t, ["reporting"], roleState);
  const ck = failingRoleCheck(ports.ck, ["reporting/operator"]);
  const launched = [];
  const output = [];
  const code = await main(
    {
      ...ports,
      ck,
      readFile: () => "{}",
      sessions: ({ output }, request) => {
        launched.push(request.addresses[0]);
        output(
          JSON.stringify({
            sessions: [{ role: request.addresses[0], state: "live" }],
          }),
        );
      },
      output: (text) => output.push(text),
    },
    ["--root", "/", "coordinator", "reporting/operator"],
  );
  assert.equal(code, 1);
  assert.deepEqual(ck.checks, [["coordinator"], ["reporting/operator"]]);
  assert.deepEqual(launched, ["coordinator"]);
  assert.deepEqual(JSON.parse(output[0]).sessions, [
    { role: "coordinator", state: "live" },
    {
      role: "reporting/operator",
      state: "blocked",
      reason: "coordination-kit role check failed",
      roleCheck: {
        failing: ["reporting/operator"],
        reason: "socket unavailable",
      },
    },
  ]);
});

test("an unscoped start skips unbound roles and a selected one is blocked", async (t) => {
  const state = {
    ...roleState,
    roles: [
      ...roleState.roles,
      roleEntry("unbound", { harness: "codex", conversations: {} }),
    ],
  };
  const launched = [];
  const output = [];
  const ports = {
    ...workspacePorts(t, ["reporting"], state),
    readFile: () => "{}",
    sessions: ({ output }, request) => {
      launched.push(request.addresses[0]);
      if (request.addresses[0] === "unbound")
        throw new Error("unbound: no registered codex conversation");
      output(
        JSON.stringify({
          sessions: [{ role: request.addresses[0], state: "live" }],
        }),
      );
    },
    output: (text) => output.push(text),
  };
  assert.equal(await main(ports, ["--root", "/"]), 0);
  assert.equal(launched.includes("unbound"), false);
  assert.deepEqual(
    JSON.parse(output[0]).sessions.find(({ role }) => role === "unbound"),
    { role: "unbound", harness: "codex", state: "unbound", action: "none" },
  );
  assert.equal(await main(ports, ["--root", "/", "unbound"]), 1);
  assert.equal(JSON.parse(output[1]).sessions[0].state, "blocked");
});

test("a selected role does not start its externally managed runner", async (t) => {
  const role = "reporting/operator";
  const result = await main(
    {
      ...workspacePorts(t, ["reporting"], roleState),
      readFile: () =>
        JSON.stringify({ deliveryStartup: { reporting: "external" } }),
      dk: () => assert.fail("start contacted an externally managed runner"),
      output: (text) => assert.deepEqual(JSON.parse(text).runners, []),
      sessions: ({ output }) =>
        output(JSON.stringify({ sessions: [{ role, state: "live" }] })),
    },
    ["--root", "/", role],
  );
  assert.equal(result, 0);
});

test("start rejects unknown app metadata before reconciling sessions or runners", async (t) => {
  await assert.rejects(
    main(
      {
        ...workspacePorts(t, ["reporting"], roleState),
        dk: () =>
          assert.fail("start contacted Delivery Kit with invalid metadata"),
        readFile: () =>
          JSON.stringify({ deliveryStartup: { unknown: "external" } }),
        sessions: () => assert.fail("start used invalid metadata"),
      },
      ["--root", "/", "reporting/operator"],
    ),
    /unknown app in deliveryStartup: unknown/i,
  );
});

test("delivery apps come from the workspace Delivery Kit status listing", () => {
  const workspaceDk = deliveryKitStatus([{ app: "sample", path: "/sample" }]);
  assert.deepEqual(
    listDeliveryApps(
      { workspaceDk, env: { ...nativeEnv, PATH: "/bin" } },
      root,
    ),
    [{ app: "sample", path: "/sample" }],
  );
  assert.deepEqual(workspaceDk.calls, [
    {
      args: ["status"],
      env: {
        DELIVERY_KIT_ROOT: root,
        COORDINATION_KIT_ROOT: root,
        PATH: "/bin",
      },
    },
  ]);
  assert.deepEqual(listDeliveryApps({ workspaceDk: null }, root), []);
  const reply = (status, stdout, stderr = "") => ({
    workspaceDk: () => ({ status, stdout, stderr }),
  });
  assert.throws(
    () =>
      listDeliveryApps(reply(1, "", "delivery-kit: invalid workspace\n"), root),
    /delivery-kit status failed: delivery-kit: invalid workspace$/,
  );
  for (const apps of [
    [{ id: "sample", path: "/sample" }],
    [{ appId: "sample", path: "sample" }],
    [
      { appId: "sample", path: "/a" },
      { appId: "sample", path: "/b" },
    ],
  ])
    assert.throws(
      () =>
        listDeliveryApps(reply(0, JSON.stringify({ schema: 1, apps })), root),
      /Unexpected delivery-kit status output/,
    );
});

test("unscoped runner selection follows startup mode and role scope follows app membership", () => {
  const apps = [
    { app: "external", path: "/external" },
    { app: "other", path: "/other" },
    { app: "selected", path: "/selected" },
  ];
  const startup = {
    selected: "coordinator",
    other: "coordinator",
    external: "external",
  };
  assert.deepEqual(managedRunnerApps(apps, startup), ["other", "selected"]);
  assert.deepEqual(managedRunnerApps(apps, startup, ["selected", "external"]), [
    "selected",
  ]);
  assert.deepEqual(managedRunnerApps(apps, startup, []), []);
});

test("start passes the role list revision on and skips the runners of unselected apps", async (t) => {
  const ports = workspacePorts(t, ["reporting"], roleState);
  const revisions = [];
  const result = await main(
    {
      ...ports,
      readFile: () =>
        JSON.stringify({ deliveryStartup: { reporting: "coordinator" } }),
      dk: () => assert.fail("start contacted the app of an unselected app"),
      sessions: ({ output, ck }, request, revision) => {
        assert.equal(ck, ports.ck);
        revisions.push(revision);
        output(
          JSON.stringify({
            sessions: [{ role: request.addresses[0], state: "live" }],
          }),
        );
      },
      output: () => {},
    },
    ["--root", "/", "coordinator"],
  );
  assert.equal(result, 0);
  assert.deepEqual(revisions, [3]);
  assert.deepEqual(
    ports.ck.calls.map(({ root, args }) => [root, ...args]),
    [
      ["/", "role", "list"],
      ["/", "wake", "status"],
      ["/", "role", "check", "coordinator"],
    ],
  );
});
