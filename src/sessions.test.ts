import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import { runSessionCommand } from "./sessions.ts";
import { runStart } from "./start.ts";
import { command } from "./testing/command.ts";
import { coordinationKit, crew, type FixtureState } from "./testing/coordination-kit.ts";
import { installKit } from "./testing/installed-kit.ts";
import { codes, id, SOCKET, workspace } from "./testing/workspace.ts";
import type { CkPort, Ports, ProcessInfo } from "./types.ts";

const sessions = command(runSessionCommand);
const start = command(runStart, "start");

/** The layout of a workspace that holds nothing yet. */
function emptyWorkspace(test: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "workspace-kit-session-"));
  test.onTestFinished(() => rmSync(root, { recursive: true }));
  const coordinationDir = join(root, ".coordination-kit");
  return { root, coordinationDir, stateDir: join(root, ".workspace-kit") };
}

const ID = "12345678-1234-1234-1234-123456789abc";

/** The crew ada/tech with a Codex and a Claude session in one checkout, and ops without any. */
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
  const { code, report } = await run(sessions, "status", "--session", "ada-tech");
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

test("status leaves delivery out of a workspace that does not configure it", async (t) => {
  const { ports, run } = workspace(t, crews);
  ports.dk = () => assert.fail("status calls no Delivery Kit");
  const { code, report } = await run(sessions, "status");
  assert.equal(code, 0);
  assert.deepEqual(report.delivery, {
    managed: false,
    configuredBy: [],
    runner: { status: "not configured" },
    apps: [],
  });
});

test("status is complete only when it read every source", async (t) => {
  const { ck, ports, run, state } = workspace(t, crews, { delivery: { managed: true } });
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
    const { code, report } = await run(sessions, "status", "--session", "ada-tech");
    assert.equal(code, expected.length ? 1 : 0);
    assert.deepEqual(codes(report), expected);
    assert.equal(report.complete, expected.length === 0, expected.join());
  }
  Object.assign(ports, working);
  // The store is absent when nothing is recorded yet, which is a complete read.
  state.coordination = { store: { status: "absent" } };
  assert.equal((await run(sessions, "status")).report.complete, true);
  state.coordination = { store: { status: "unavailable", reason: "store-unreadable" } };
  const { report } = await run(sessions, "status", "ada/tech");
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
    const { report } = await run(sessions, "status", "--session", "ada-tech");
    assert.equal(report.sessions[0].state, "live");
    return codes(report);
  };
  assert.deepEqual(await problems({}), []);
  assert.deepEqual(await problems({ mode: "bypass" }), ["mode-mismatch"]);
  assert.deepEqual(await problems({ mode: null }), ["mode-mismatch"]);
  assert.deepEqual(await problems({ remoteRequested: false }), ["remote-configuration-mismatch"]);
  assert.deepEqual(tmuxCalls, [], "status leaves tmux alone");
});

test("status reports the workspace's delivery runner and each app's last outcome", async (t) => {
  const layout = emptyWorkspace(t);
  const { coordinationDir, root } = layout;
  mkdirSync(coordinationDir);
  writeFileSync(
    join(root, "workspace-kit.json"),
    JSON.stringify({ schema: 6, delivery: { managed: true } }),
  );
  installKit(layout.root);
  let output: any;
  let runnerFields = true;
  let notify: unknown = ["games-workspace", "example/ops"];
  const pushSha = "a".repeat(40);
  const lastDeployedSha = "b".repeat(40);
  const calls: string[][] = [];
  const ckState: FixtureState = {
    revision: 1,
    codexControlSocket: "/run/codex.sock",
    crews: [crew("example/ops", { cwd: root }, { conversation: ID })],
  };
  const ports: Ports = {
    ck: coordinationKit(ckState),
    processes: () => [],
    panes: () => [],
    output: (text) => (output = JSON.parse(text)),
    dk: (args) => {
      calls.push(args);
      return {
        status: 0,
        stdout: JSON.stringify({
          schema: 1,
          runner: runnerFields
            ? {
                status: "running",
                runnerLockHeld: true,
                loopLockHeld: true,
                idle: true,
                identity: { pid: 123 },
                identityStatus: "current",
                notify,
                provenance: {
                  residentStatus: "attested",
                  resident: { version: "24.0.0" },
                },
              }
            : {},
          apps: [
            {
              appId: "example",
              delivery: {
                pushSha,
                ci: "success",
                deployment: "pending",
                lastDeployedSha,
              },
            },
          ],
        }),
      };
    },
  };
  assert.equal(await sessions(ports, ["status", "--root", root]), 0);
  assert.deepEqual(output.problems, []);
  assert.deepEqual(calls, [["status", "--root", root]]);
  assert.equal(output.crewCheck.ok, true);
  const runner = {
    status: "running",
    runnerLockHeld: true,
    loopLockHeld: true,
    idle: true,
    notify: ["games-workspace", "example/ops"],
    identityStatus: "current",
    deliveryKitVersion: "24.0.0",
  };
  assert.deepEqual(output.delivery, {
    managed: true,
    configuredBy: [`${join(root, "workspace-kit.json")}/delivery`],
    runner,
    apps: [
      {
        app: "example",
        deliveryMode: null,
        initialEnabled: null,
        desiredState: null,
        outcome: {
          pushSha,
          ci: "success",
          deployment: "pending",
          lastDeployedSha,
        },
      },
    ],
  });

  // A runner that is not current reports null notify; a malformed value is not passed on.
  for (const value of [null, "games-workspace", [1]]) {
    notify = value;
    // eslint-disable-next-line no-await-in-loop
    await sessions(ports, ["status", "--root", root]);
    assert.equal(output.delivery.runner.notify, null);
  }

  // Coordination Kit lists the session's wake server as stale; the counts are unchanged.
  ckState.coordination = {
    staleServers: [{ session: "example-ops", crew: "example/ops" }],
  };
  assert.equal(await sessions(ports, ["status", "--root", root]), 0);
  assert.deepEqual(output.problems, [
    {
      code: "wake-server-stale",
      message:
        "the wake server runs a Coordination Kit that is no longer installed; " +
        "reconnect /mcp in the session, or run workspace-kit restart --session example-ops",
      subject: "example-ops",
    },
  ]);
  assert.deepEqual(output.coordination.crews, {
    "example/ops": { pendingQuestions: 0, unread: 0 },
  });
  delete ckState.coordination;

  runnerFields = false;
  assert.equal(await sessions(ports, ["status", "--root", root]), 1);
  assert.deepEqual(output.delivery.runner, {
    status: "unavailable",
    reason: "Delivery Kit status did not describe the runner",
  });
  assert.deepEqual(output.problems, [
    {
      code: "delivery-unavailable",
      message: "status unavailable: Delivery Kit status did not describe the runner",
      subject: "delivery-kit",
    },
  ]);
});

test("instructions send --session reaches only a session that is live as its settings say", async (t) => {
  const { client, ports, run, sent, state, tmuxCalls } = workspace(t, crews);
  const send = () => run(sessions, "instructions", "send", "--session", "ada-tech");
  const missing = await send();
  assert.equal(missing.code, 1);
  assert.equal(missing.report.sessions[0].orientation.state, "not-sent");
  assert.deepEqual(codes(missing.report), ["instructions-not-sent"]);
  assert.match(missing.report.sessions[0].orientation.reason, /not live/);
  await run(start, ...CODEX);
  sent.length = 0;
  tmuxCalls.length = 0;
  const { process } = client("ada-tech");
  process.remoteRequested = false;
  const local = await send();
  assert.equal(local.code, 1);
  assert.deepEqual(codes(local.report), ["remote-configuration-mismatch", "instructions-not-sent"]);
  process.remoteRequested = true;
  process.conversation = id(9);
  assert.equal((await send()).report.sessions[0].orientation.state, "not-sent");
  process.conversation = id(1);
  assert.deepEqual(sent, []);
  const reached = await send();
  assert.equal(reached.code, 0);
  assert.deepEqual(codes(reached.report), []);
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
