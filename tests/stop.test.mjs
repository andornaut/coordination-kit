import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inspectPanes } from "../scripts/session-observation.mjs";
import { main as start } from "../scripts/start.mjs";
import { main as stop } from "../scripts/stop.mjs";
import { coordinationKit, roleEntry } from "./fixtures/coordination-kit.mjs";

const id = "12345678-1234-1234-1234-123456789abc";

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "workspace-kit-stop-"));
  const varDir = join(root, "var");
  mkdirSync(varDir);
  t.after(() => rmSync(root, { recursive: true }));
  writeFileSync(
    join(root, "workspace-kit.json"),
    JSON.stringify({
      sessions: { namespace: "fixture" },
      deliveryStartup: { example: "coordinator", external: "external" },
    }),
  );
  const state = {
    revision: 4,
    stateDir: varDir,
    apps: [
      { app: "example", path: root },
      { app: "external", path: root },
    ],
    roles: [
      roleEntry("operator", {
        app: "example",
        conversations: { codex: id },
        worktree: root,
        cwd: root,
      }),
    ],
    questions: [],
  };
  const calls = [];
  const output = [];
  const ports = {
    ck: coordinationKit(state),
    env: { CODEX_THREAD_ID: id, CLAUDE_CODE_SESSION_ID: "unrelated" },
    processes: () => [],
    panes: () => [],
    sleep: async () => {},
    setWakePaused: async (_, paused) => {
      calls.push(["wakes", paused]);
    },
    dk: (args, env) => {
      const app = args[1];
      assert.deepEqual(args, ["stop", app, "--root", root]);
      assert.equal(env.DELIVERY_KIT_ROOT, undefined);
      assert.equal(env.CODEX_THREAD_ID, undefined);
      assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
      calls.push([args[0], app]);
      return {
        status: 0,
        stdout: JSON.stringify({
          schema: 1,
          appId: app,
          method: "none",
          pid: null,
          stopped: true,
          locksFree: true,
        }),
      };
    },
    output: (line) => output.push(line),
  };
  const frontend = {
    pid: 42,
    cwd: root,
    id,
    harness: "codex",
    remoteRequested: true,
  };
  const pane = {
    pane: "%1",
    session: "codex-fixture",
    name: "app_example_operator",
    role: "operator",
    harness: "codex",
    id,
    frontends: [frontend],
  };
  return { root, state, ports, calls, output, frontend, pane };
}

test("stop fences wakes before draining exact managed apps and retries without clearing", async (t) => {
  const { root, ports, calls, output } = workspace(t);
  const args = ["--root", root];
  assert.equal(await stop(ports, args), 0);
  assert.equal(await stop(ports, args), 0);
  assert.deepEqual(calls, [
    ["wakes", true],
    ["stop", "example"],
    ["wakes", true],
    ["stop", "example"],
  ]);
  assert.deepEqual(JSON.parse(output.at(-1)), {
    sessions: [
      {
        role: "operator",
        harness: "codex",
        state: "stopped",
        action: "already-stopped",
      },
    ],
    runners: [{ app: "example", action: "already-stopped" }],
    wakes: { paused: true },
  });
  await assert.rejects(
    stop(ports, [...args, "operator"]),
    /stop takes no ADDRESS/,
  );
});

test("stop verifies a normal exit when draft and question visibility is unavailable", async (t) => {
  for (const harness of ["codex", "claude"]) {
    const { root, state, ports, calls, output, frontend, pane } = workspace(t);
    state.roles[0].harness = harness;
    state.roles[0].conversations = { claude: null, codex: null, [harness]: id };
    frontend.harness = harness;
    let live = true;
    const unmarked = {
      ...pane,
      name: "user-window",
      role: "",
      harness: "",
      id: "",
    };
    assert.equal(
      await stop(
        {
          ...ports,
          processes: () => (live ? [frontend] : []),
          panes: () => [
            { ...unmarked, frontends: live ? [frontend] : [], shell: !live },
          ],
          tmux: (args) => {
            if (args[0] === "capture-pane") throw new Error("unavailable");
            calls.push(args);
            live = false;
          },
        },
        ["--root", root],
      ),
      0,
    );
    assert.deepEqual(calls.slice(0, 2), [
      ["wakes", true],
      ["stop", "example"],
    ]);
    assert.equal(calls.length, 3);
    assert.equal(calls[2][3], pane.pane);
    assert.match(calls[2][4], new RegExp(harness));
    assert.equal(calls[2][5], "send-keys -t %1 C-d");
    assert.deepEqual(
      JSON.parse(output.at(-1)).sessions.map(({ role, state }) => [
        role,
        state,
      ]),
      [["operator", "stopped"]],
    );
    assert.doesNotMatch(output.join("\n"), /blocked|unavailable/);
  }
});

test("stop preserves known prompts and reports a genuine exit failure", async (t) => {
  const { root, state, ports, calls, output, frontend, pane } = workspace(t);
  const resident = {
    ...ports,
    processes: () => [frontend],
    panes: () => [pane],
    tmux: (args) => {
      if (args[0] === "capture-pane") return "";
      calls.push(args);
    },
  };
  const args = ["--root", root];
  state.questions = [
    { id: "q-operator-1", role: "operator", state: "pending", title: "Ship?" },
  ];
  assert.equal(await stop(resident, args), 1);
  assert.equal(calls.length, 2);
  assert.match(JSON.parse(output.at(-1)).sessions[0].reason, /pending prompt/);
  assert.deepEqual(ports.ck.calls.at(-1).args, [
    "question",
    "list",
    "--state",
    "pending",
  ]);
  state.questions = [];
  assert.equal(await stop(resident, args), 1);
  assert.deepEqual(
    calls.slice(-2).map((call) => call[5]),
    ["send-keys -t %1 C-d", "send-keys -t %1 C-d"],
  );
  assert.match(
    JSON.parse(output.at(-1)).sessions[0].reason,
    /Pane %1, conversation .*Graceful exit did not complete/,
  );
});

test("stop preserves all apps when the fence fails and reports an unverified stop receipt", async (t) => {
  const { root, ports, calls, output } = workspace(t);
  await assert.rejects(
    stop(
      {
        ...ports,
        setWakePaused: async () => {
          throw new Error("wake lock busy");
        },
      },
      ["--root", root],
    ),
    /wake lock busy/,
  );
  assert.deepEqual(calls, []);
  assert.equal(
    await stop(
      {
        ...ports,
        dk: () => ({
          status: 0,
          stdout: JSON.stringify({
            schema: 1,
            appId: "external",
            method: "none",
            pid: null,
            stopped: true,
            locksFree: true,
          }),
        }),
      },
      ["--root", root],
    ),
    1,
  );
  const [runner] = JSON.parse(output.at(-1)).runners;
  assert.equal(runner.action, "blocked");
  assert.match(runner.reason, /drained stop/);
});

test("start clears the fence only after full exact restart", async (t) => {
  const { root, ports, calls, output, frontend, pane } = workspace(t);
  const starting = {
    ...ports,
    wakePaused: () => true,
    processes: () => [frontend],
    panes: () => [pane],
    sessions: ({ output }) => {
      output(
        JSON.stringify({ sessions: [{ harness: "codex", state: "live" }] }),
      );
    },
    dk: (args) => {
      const app = args[1];
      calls.push([args[0], app]);
      return {
        status: 0,
        stdout: JSON.stringify({
          appId: app,
          status: "running",
          identity_status: "current",
          identity: { pid: 42 },
          runner_lock_held: true,
          loop_lock_held: true,
        }),
      };
    },
  };
  assert.equal(await start(starting, ["--root", root, "operator"]), 0);
  assert.equal(
    await start({ ...starting, panes: () => [] }, ["--root", root]),
    1,
  );
  assert.deepEqual(calls, [
    ["status", "example"],
    ["status", "example"],
  ]);
  assert.deepEqual(JSON.parse(output.at(-1)).wakes, {
    paused: true,
    resumed: false,
    reason: "Could not verify every registered session is live",
  });
  assert.equal(await start(starting, ["--root", root]), 0);
  assert.deepEqual(calls.slice(-3), [
    ["status", "example"],
    ["status", "example"],
    ["wakes", false],
  ]);
});

test("start cannot reconcile runners concurrently with stop", async (t) => {
  const { root, ports } = workspace(t);
  let allowStop;
  let entered;
  const gate = new Promise((resolve) => {
    allowStop = resolve;
  });
  const paused = new Promise((resolve) => {
    entered = resolve;
  });
  const stopping = stop(
    {
      ...ports,
      setWakePaused: async () => {
        entered();
        await gate;
      },
    },
    ["--root", root],
  );
  try {
    await paused;
    await assert.rejects(
      start(
        {
          ...ports,
          wakePaused: () => true,
          dk: () => assert.fail("start must not touch runners during stop"),
        },
        ["--root", root],
      ),
      /lock unavailable/,
    );
  } finally {
    allowStop();
    await stopping;
  }
});

test("pane observation decodes printable tmux fields and keeps exact frontend ownership", (t) => {
  const { frontend } = workspace(t);
  const [pane] = inspectPanes([frontend], (argv) => {
    assert.match(argv.at(-1), /#\{q:pane_id\} \| #\{q:session_name\}/);
    return String.raw`%1 | fixture | other\ \|\ window | 0 | 42 |  |  |  | codex`;
  });
  assert.equal(pane.pane, "%1");
  assert.equal(pane.name, "other | window");
  assert.deepEqual(pane.frontends, [frontend]);
});

test("stop refuses before pausing wakes when the role list revision changes", async (t) => {
  const { root, state, ports, calls } = workspace(t);
  const ck = (...args) => {
    const result = ports.ck(...args);
    if (args[1][0] === "role") state.revision++;
    return result;
  };
  await assert.rejects(
    stop({ ...ports, ck }, ["--root", root]),
    /Registry changed; re-plan before retrying stop/,
  );
  assert.deepEqual(calls, []);
});
