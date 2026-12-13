import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main as start } from "../scripts/start.mjs";
import { main as stop } from "../scripts/stop.mjs";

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
  const config = {
    apps: {
      example: { path: ".", roles: ["operator"] },
      external: { path: ".", roles: [] },
    },
  };
  const registry = {
    revision: 4,
    harness: "codex",
    roles: { operator: { worktree: ".", conversations: { codex: id } } },
    host: { root: "." },
    operations: {
      example: { busOwner: "operator" },
      external: { busOwner: "operator" },
    },
  };
  const calls = [];
  const output = [];
  const ports = {
    loadLayout: () => ({ root, varDir, config }),
    readRegistry: () => registry,
    env: { CODEX_THREAD_ID: id, CLAUDE_CODE_SESSION_ID: "unrelated" },
    processes: () => [],
    panes: () => [],
    setWakePaused: async (_, paused) => {
      calls.push(["wakes", paused]);
    },
    dk: (app, args, env) => {
      assert.equal(env.DELIVERY_KIT_ROOT, root);
      assert.equal(env.CODEX_THREAD_ID, undefined);
      assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
      calls.push(args);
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
  return { root, registry, ports, calls, output, frontend, pane };
}

test("stop fences wakes before draining exact managed lanes and retries without clearing", async (t) => {
  const { root, ports, calls, output } = workspace(t);
  const args = ["--root", root];
  assert.equal(await stop(ports, args), 0);
  assert.equal(await stop(ports, args), 0);
  assert.deepEqual(calls, [
    ["wakes", true],
    ["runner", "stop", "--app", "example"],
    ["wakes", true],
    ["runner", "stop", "--app", "example"],
  ]);
  assert.match(output.join("\n"), /runner example .*already-stopped/);
  await assert.rejects(
    stop(ports, [...args, "--role", "operator"]),
    /Unknown option/,
  );
});

test("stop preserves an exact live frontend without presenting-client clearance", async (t) => {
  const { root, ports, calls, output, frontend, pane } = workspace(t);
  assert.equal(
    await stop(
      {
        ...ports,
        processes: () => [frontend],
        panes: () => [pane],
        tmux: () =>
          assert.fail("an unverified frontend must not receive input"),
      },
      ["--root", root],
    ),
    1,
  );
  assert.deepEqual(calls, [
    ["wakes", true],
    ["runner", "stop", "--app", "example"],
  ]);
  assert.match(output.join("\n"), /operator.*blocked.*\/exit/);
});

test("stop preserves all lanes when the fence fails and reports an unverified stop receipt", async (t) => {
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
  assert.match(output.join("\n"), /runner example .*blocked.*drained stop/);
});

test("start clears the fence only after full exact restart", async (t) => {
  const { root, ports, calls, output, frontend, pane } = workspace(t);
  const starting = {
    ...ports,
    wakePaused: () => true,
    processes: () => [frontend],
    panes: () => [pane],
    sessions: ({ output }) => {
      output(JSON.stringify({ slots: [{ harness: "codex", state: "live" }] }));
    },
    dk: (app, args) => {
      calls.push(args);
      return {
        status: 0,
        stdout: JSON.stringify({
          status: "running",
          identity_status: "current",
          identity: { pid: 42 },
          runner_lock_held: true,
          loop_lock_held: true,
        }),
      };
    },
  };
  assert.equal(
    await start(starting, ["--root", root, "--role", "operator"]),
    0,
  );
  assert.equal(
    await start({ ...starting, panes: () => [] }, ["--root", root]),
    1,
  );
  assert.deepEqual(calls, [
    ["status", "--app", "example"],
    ["status", "--app", "example"],
  ]);
  assert.match(output.join("\n"), /Workspace wakes remain paused/);
  assert.equal(await start(starting, ["--root", root]), 0);
  assert.deepEqual(calls.slice(-2), [
    ["status", "--app", "example"],
    ["wakes", false],
  ]);
});
