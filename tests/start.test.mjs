import assert from "node:assert/strict";
import { test } from "node:test";
import {
  main,
  parseStartArgs,
  reconcileRunner,
  usage,
} from "../scripts/start.mjs";

const app = "sample";
const root = "/workspace";
const nativeEnv = {
  CLAUDE_CODE_SESSION_ID: "fixture-claude",
  CODEX_THREAD_ID: "fixture-codex",
};
const stopped = {
  status: "not running",
  runner_lock_held: false,
  loop_lock_held: false,
  identity: null,
};
const running = {
  status: "running",
  runner_lock_held: true,
  loop_lock_held: true,
  identity: { pid: 5151 },
  identity_status: "current",
  coordinator_cli: { supported: true },
};
const receipt = {
  schema: 1,
  appId: app,
  method: "spawn",
  pid: 5151,
  status: { running: true },
};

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
      [["status", "--app", app]],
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
      ["status", "--app", app],
      ["runner", "start", "--app", app],
      ["status", "--app", app],
    ],
  );
  for (const { env } of ports.calls)
    assert.deepEqual(env, {
      DELIVERY_KIT_ROOT: root,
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
    [receipt, { ...running, identity: { pid: 5152 } }, /PID differs/],
    [receipt, { ...running, loop_lock_held: false }, /loop lock/],
    [
      receipt,
      { ...running, identity_status: "unattested" },
      /identity is not current/,
    ],
    [receipt, { ...running, coordinator_cli: {} }, /coordinator CLI/],
  ];
  for (const [startReceipt, status, reason] of scenarios) {
    const ports = runnerPorts([stopped, startReceipt, status]);
    const result = reconcileRunner(ports, root, app);
    assert.equal(result.action, "blocked");
    assert.match(result.reason, reason);
    assert.ok(ports.calls.length <= 3, "startup must never retry on ambiguity");
  }
});

test("workspace metadata selects managed runners and SSH independently of session readiness", async () => {
  const registry = {
    revision: 4,
    harness: "codex",
    roles: {
      maintainer: { conversations: {} },
      external: { conversations: {} },
    },
    operations: {
      sample: { busOwner: "maintainer" },
      other: { busOwner: "external" },
    },
  };
  for (const [mode, socket] of [
    ["checkout", undefined],
    ["inherit", "/caller/socket"],
    ["desktop", "/desktop/socket"],
  ]) {
    const ports = runnerPorts([stopped, receipt, running]);
    const output = [];
    const code = await main(
      {
        ...ports,
        loadLayout: () => ({
          root: "/",
          config: { apps: { sample: {}, other: {} } },
        }),
        readRegistry: () => registry,
        readFile: () =>
          JSON.stringify({
            deliverySshAgent: mode,
            deliveryStartup: { sample: "coordinator", other: "external" },
          }),
        sessions: ({ output }, args) => {
          const role = args[2];
          assert.deepEqual(args, [
            "resume",
            "--role",
            role,
            "--root",
            "/",
          ]);
          output(
            JSON.stringify({
              slots: [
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
      ["--root", "/"],
    );
    assert.equal(code, 1, "blocked session remains visible");
    const start = ports.calls.find(({ args }) => args[0] === "runner");
    assert.equal(start.env.SSH_AUTH_SOCK, socket);
    assert.equal(
      Object.hasOwn(start.env, "SSH_AUTH_SOCK"),
      socket !== undefined,
    );
    assert.match(output[0], /runner sample  pid 5151  started/);
    assert.doesNotMatch(output[0], /runner other/);
  }
});

test("startup no longer accepts a force-rebind flag", () => {
  assert.throws(() => parseStartArgs(["--force-rebind"]), /Unknown option/);
  assert.doesNotMatch(usage, /--force-rebind/);
});
