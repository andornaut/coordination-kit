import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import { inspectPanes } from "./session-observation.ts";
import { marker } from "./session-plan.ts";
import { main as start } from "./start.ts";
import { main as stop } from "./stop.ts";
import {
  coordinationKit,
  type FixtureRole,
  type FixtureState,
  roleEntry,
} from "./testing/coordination-kit.ts";
import type { Env, Pane, Ports, ProcessInfo, Session, Tmux } from "./types.ts";

const id = "12345678-1234-1234-1234-123456789abc";

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "workspace-kit-stop-"));
  const coordinationDir = join(root, ".coordination-kit");
  mkdirSync(coordinationDir);
  t.onTestFinished(() => rmSync(root, { recursive: true }));
  writeFileSync(
    join(root, "workspace-kit.json"),
    JSON.stringify({
      schema: 6,
      tmuxSessionSuffix: "fixture",
      delivery: { managed: true },
    }),
  );
  const state: FixtureState & { roles: FixtureRole[]; revision: number } = {
    revision: 4,
    stateDir: coordinationDir,
    roles: [
      roleEntry("operator", {
        app: "example",
        conversations: { codex: id },
        cwd: root,
      }),
    ],
    questions: [],
  };
  const calls: unknown[][] = [];
  const output: string[] = [];
  const ck = coordinationKit(state);
  const ports = {
    ck,
    env: {
      CODEX_THREAD_ID: id,
      CLAUDE_CODE_SESSION_ID: "unrelated",
      COORDINATION_KIT_ROOT: "/elsewhere",
      DELIVERY_KIT_ROOT: "/elsewhere",
    },
    processes: () => [],
    panes: () => [],
    sleep: async () => {},
    setWakePaused: async (paused: boolean) => {
      calls.push(["wakes", paused]);
    },
    dk: (args: string[], env: Env = {}) => {
      assert.deepEqual(args, ["runner", "stop", "--root", root]);
      assert.equal(env.DELIVERY_KIT_ROOT, undefined);
      assert.equal(env.COORDINATION_KIT_ROOT, undefined);
      assert.equal(env.CODEX_THREAD_ID, undefined);
      assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
      calls.push(["stop"]);
      return {
        status: 0,
        stdout: JSON.stringify({
          schema: 1,
          locksFree: true,
          method: "none",
          pid: null,
          problems: [],
          stopped: true,
          warnings: [],
        }),
      };
    },
    output: (line: string) => output.push(line),
  } satisfies Ports;
  const frontend: ProcessInfo = {
    pid: 42,
    cwd: root,
    id,
    harness: "codex",
    remoteRequested: true,
    mode: "auto",
  };
  const pane: Pane = {
    pane: "%1",
    session: "codex-fixture",
    name: "example",
    role: "operator",
    harness: "codex",
    id,
    frontends: [frontend],
  };
  return { root, state, ports, calls, output, frontend, pane };
}

test("stop fences wakes before draining exact managed apps and retries without clearing", async (t) => {
  const { calls, output, ports, root } = workspace(t);
  const args = ["--all", "--root", root];
  assert.equal(await stop(ports, args), 0);
  assert.equal(await stop(ports, args), 0);
  assert.deepEqual(calls, [["wakes", true], ["stop"], ["wakes", true], ["stop"]]);
  const stopped = {
    role: "operator",
    harness: "codex",
    state: "stopped",
    action: "already-stopped",
  };
  assert.deepEqual(JSON.parse(String(output.at(-1))), {
    schema: 2,
    sessions: [stopped],
    runner: { action: "already-stopped" },
    wakes: { paused: true },
    problems: [],
    warnings: [],
  });
});

test("stop ADDRESS exits only the selected sessions and leaves wakes and the runner alone", async (t) => {
  const { calls, output, ports, root, state } = workspace(t);
  state.roles.push(roleEntry("other", { app: "other", conversations: { codex: null }, cwd: root }));
  const args = ["--root", root];
  assert.equal(await stop(ports, [...args, "example"]), 0);
  assert.deepEqual(calls, []);
  assert.deepEqual(JSON.parse(String(output.at(-1))), {
    schema: 2,
    sessions: [
      {
        role: "operator",
        harness: "codex",
        state: "stopped",
        action: "already-stopped",
      },
    ],
    runner: null,
    wakes: null,
    problems: [],
    warnings: [],
  });
  await assert.rejects(stop(ports, [...args, "missing"]), /Unknown ADDRESS missing/);
});

test("stop verifies a normal exit when draft and question visibility is unavailable", async (t) => {
  for (const harness of ["codex", "claude"]) {
    const { calls, frontend, output, pane, ports, root, state } = workspace(t);
    state.roles[0]!.harness = harness;
    state.roles[0]!.conversations = { claude: null, codex: null, mistral: null, [harness]: id };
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
      // eslint-disable-next-line no-await-in-loop
      await stop(
        {
          ...ports,
          processes: () => (live ? [frontend] : []),
          panes: () => [{ ...unmarked, frontends: live ? [frontend] : [], shell: !live }],
          tmux: ((args: string[]) => {
            if (args[0] === "capture-pane") {
              throw new Error("unavailable");
            }
            calls.push(args);
            live = false;
          }) as Tmux,
        },
        ["--all", "--root", root],
      ),
      0,
    );
    assert.deepEqual(calls.slice(0, 2), [["wakes", true], ["stop"]]);
    assert.equal(calls.length, 3);
    assert.equal(calls[2]![3], pane.pane);
    assert.match(String(calls[2]![4]), new RegExp(harness));
    assert.equal(calls[2]![5], "send-keys -t %1 C-d");
    assert.deepEqual(
      JSON.parse(String(output.at(-1))).sessions.map(
        ({ role, state }: { role: string; state: string }) => [role, state],
      ),
      [["operator", "stopped"]],
    );
    assert.doesNotMatch(output.join("\n"), /blocked|unavailable/);
  }
});

test("stop preserves known prompts and reports a genuine exit failure", async (t) => {
  const { calls, frontend, output, pane, ports, root, state } = workspace(t);
  const resident = {
    ...ports,
    processes: () => [frontend],
    panes: () => [pane],
    tmux: ((args: string[]) => {
      if (args[0] === "capture-pane") {
        return "";
      }
      calls.push(args);
      return undefined;
    }) as Tmux,
  };
  const args = ["--all", "--root", root];
  state.questions = [{ id: "q-operator-1", role: "operator", state: "pending", title: "Ship?" }];
  assert.equal(await stop(resident, args), 1);
  assert.equal(calls.length, 2);
  const pending = JSON.parse(String(output.at(-1)));
  assert.match(pending.sessions[0].reason, /pending prompt/);
  assert.deepEqual(pending.problems, [
    {
      code: "session-blocked",
      message: `operator: ${pending.sessions[0].reason}`,
      subject: "operator",
    },
  ]);
  assert.deepEqual(ports.ck.calls.at(-1)?.args, ["question", "list", "--state", "pending"]);
  state.questions = [];
  assert.equal(await stop(resident, args), 1);
  assert.deepEqual(
    calls.slice(-2).map((call) => call[5]),
    ["send-keys -t %1 C-d", "send-keys -t %1 C-d"],
  );
  assert.match(
    JSON.parse(String(output.at(-1))).sessions[0].reason,
    /Pane %1, conversation .*Graceful exit did not complete/,
  );
});

test("stop preserves all apps when the fence fails and reports an unverified stop receipt", async (t) => {
  const { calls, output, ports, root } = workspace(t);
  await assert.rejects(
    stop(
      {
        ...ports,
        setWakePaused: async () => {
          throw new Error("wake lock busy");
        },
      },
      ["--all", "--root", root],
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
            method: "none",
            pid: null,
            stopped: true,
            locksFree: false,
          }),
        }),
      },
      ["--all", "--root", root],
    ),
    1,
  );
  const { problems, runner } = JSON.parse(String(output.at(-1)));
  assert.equal(runner.action, "blocked");
  assert.deepEqual(problems, [{ code: "runner-blocked", message: `runner: ${runner.reason}` }]);
  assert.match(runner.reason, /idle stop \(it returned no stop receipt with the locks free\)/);
  await stop({ ...ports, dk: () => ({ status: 1, stdout: "", stderr: "runner lock busy" }) }, [
    "--all",
    "--root",
    root,
  ]);
  assert.match(
    JSON.parse(String(output.at(-1))).runner.reason,
    /idle stop \(delivery-kit runner stop failed: runner lock busy\)/,
  );
});

test("start clears the fence only after full exact restart", async (t) => {
  const { calls, frontend, output, pane, ports, root } = workspace(t);
  const starting = {
    ...ports,
    wakePaused: () => true,
    processes: () => [frontend],
    panes: () => [pane],
    launchSessions: async () => {
      return [{ harness: "codex", state: "live" }] as Session[];
    },
    dk: (args: string[]) => {
      calls.push([args[0]]);
      return {
        status: 0,
        stdout: JSON.stringify({
          runner: {
            status: "running",
            identityStatus: "current",
            identity: { pid: 42 },
            runnerLockHeld: true,
            loopLockHeld: true,
          },
        }),
      };
    },
  };
  assert.equal(await start(starting, ["--root", root, "operator"]), 0);
  assert.equal(await start({ ...starting, panes: () => [] }, ["--all", "--root", root]), 1);
  assert.deepEqual(calls, [["status"]]);
  assert.deepEqual(JSON.parse(String(output.at(-1))).wakes, {
    paused: true,
    resumed: false,
    reason: "Could not verify every registered session is live",
  });
  assert.equal(await start(starting, ["--all", "--root", root]), 0);
  assert.deepEqual(calls.slice(-3), [["status"], ["status"], ["wakes", false]]);
});

test("start cannot reconcile runners concurrently with stop", async (t) => {
  const { ports, root } = workspace(t);
  let allowStop = () => {};
  let entered = () => {};
  const gate = new Promise<void>((resolve) => {
    allowStop = resolve;
  });
  const paused = new Promise<void>((resolve) => {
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
    ["--all", "--root", root],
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
        ["--all", "--root", root],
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
  const pane = inspectPanes([frontend], (argv) => {
    assert.match(String(argv.at(-1)), /#\{q:pane_id\} \| #\{q:session_name\}/);
    return String.raw`%1 | fixture | other\ \|\ window | 0 | 42 |  |  |  | codex |  | native\ \|\ title`;
  })[0]!;
  assert.equal(pane.pane, "%1");
  assert.equal(pane.name, "other | window");
  assert.equal(pane.title, "native | title");
  assert.deepEqual(pane.frontends, [frontend]);
});

test("stop refuses before pausing wakes when the role list revision changes", async (t) => {
  const { calls, ports, root, state } = workspace(t);
  const ck = (...args: Parameters<typeof ports.ck>) => {
    const result = ports.ck(...args);
    if (args[1][0] === "role") {
      state.revision++;
    }
    return result;
  };
  await assert.rejects(
    stop({ ...ports, ck }, ["--all", "--root", root]),
    /Registry changed; re-plan before retrying stop/,
  );
  assert.deepEqual(calls, []);
});

test("stop uses the verified current Vibe hook after reset, never an old argv alone", async (t) => {
  const { frontend, output, pane, ports, root, state } = workspace(t);
  const current = "abcdefab-1234-1234-1234-123456789abc";
  const role = state.roles[0]!;
  role.harness = "mistral";
  role.conversations.mistral = current;
  role.mistralSession = { nativeId: current, cwd: "/wrong", pid: 42, startTime: "1234" };
  Object.assign(frontend, { harness: "mistral", startTime: "1234" });
  Object.assign(pane, {
    session: "mistral-fixture",
    harness: "mistral",
    marker: marker(state.revision, "operator", "mistral", id),
  });
  let live = true;
  const presses: string[][] = [];
  const selected: Ports = {
    ...ports,
    processes: () => (live ? [frontend] : []),
    panes: () => [{ ...pane, dead: !live, frontends: live ? [frontend] : [] }],
    tmux: (args) => {
      if (args[0] === "if-shell") {
        presses.push(args);
        if (presses.length === 2) {
          live = false;
          role.mistralSession = null;
        }
      }
      return "";
    },
  };
  const args = ["--root", root, "operator"];
  assert.equal(await stop(selected, args), 1);
  assert.equal(presses.length, 0);
  role.mistralSession = { nativeId: current, cwd: root, pid: 42, startTime: "1234" };
  assert.equal(await stop(selected, args), 0);
  assert.equal(presses.length, 2);
  assert.equal(
    presses[0]![4],
    "#{&&:#{||:#{==:#{pane_current_command},vibe},#{==:#{pane_current_command},vibe-rs}},#{==:#{pane_in_mode},0}}",
  );
  assert.equal(role.conversations.mistral, current);
  assert.equal(JSON.parse(output.at(-1)!).sessions[0].state, "stopped");
});
