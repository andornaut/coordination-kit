import assert from "node:assert/strict";
import { join } from "node:path";

import { test } from "vitest";

import { runStart } from "./start.ts";
import { runStatus } from "./status.ts";
import { command } from "./testing/command.ts";
import { crew } from "./testing/coordination-kit.ts";
import { codes, id, workspace } from "./testing/workspace.ts";
import type { CkPort, Ports, ProcessInfo } from "./types.ts";

const readStatus = command(runStatus, "status");
const start = command(runStart, "start");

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
  const { code, report } = await run(readStatus, "--session", "ada-tech");
  assert.equal(code, 0);
  assert.equal(report.schema, 4);
  assert.equal(report.complete, true);
  assert.deepEqual([report.problems, report.warnings], [[], []]);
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
  const every = (await run(readStatus)).report;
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
  const { code, report } = await run(readStatus);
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
    const { code, report } = await run(readStatus, "--session", "ada-tech");
    assert.equal(code, expected.length ? 1 : 0);
    assert.deepEqual(codes(report), expected);
    assert.equal(report.complete, expected.length === 0, expected.join());
  }
  Object.assign(ports, working);
  // The store is absent when nothing is recorded yet, which is a complete read.
  state.coordination = { store: { status: "absent" } };
  assert.equal((await run(readStatus)).report.complete, true);
  state.coordination = { store: { status: "unavailable", reason: "store-unreadable" } };
  const { report } = await run(readStatus, "ada/tech");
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
    const { report } = await run(readStatus, "--session", "ada-tech");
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
  const { ports, root, run } = workspace(t, crews, { delivery: { managed: true } });
  const calls: string[][] = [];
  const pushSha = "a".repeat(40);
  const lastDeployedSha = "b".repeat(40);
  const delivery = { pushSha, ci: "success", deployment: "pending", lastDeployedSha };
  let runner: object = RUNNER;
  ports.dk = (args) => {
    calls.push(args);
    const apps = [{ appId: "ada", delivery }];
    return { status: 0, stdout: JSON.stringify({ schema: 1, runner, apps }) };
  };
  const { code, report } = await run(readStatus);
  assert.deepEqual([code, report.problems], [0, []]);
  assert.deepEqual(calls, [["status", "--root", root]]);
  assert.deepEqual(report.delivery, {
    managed: true,
    configuredBy: [`${join(root, "workspace-kit.json")}/delivery`],
    runner: {
      ...RUNNER,
      idle: null,
      notify: null,
      identityStatus: "unknown",
      deliveryKitVersion: null,
    },
    apps: [
      {
        app: "ada",
        deliveryMode: null,
        initialEnabled: null,
        desiredState: null,
        outcome: delivery,
      },
    ],
  });

  runner = {};
  const reason = "Delivery Kit status did not describe the runner";
  const failed = await run(readStatus);
  assert.equal(failed.code, 1);
  assert.deepEqual(failed.report.delivery.runner, { status: "unavailable", reason });
  assert.deepEqual(failed.report.problems, [
    {
      code: "delivery-unavailable",
      message: `status unavailable: ${reason}`,
      subject: "delivery-kit",
    },
  ]);
});

test("a stale wake server is a problem of its session, and the counts are unchanged", async (t) => {
  const { run, state } = workspace(t, crews);
  state.coordination = { staleServers: [{ session: "ada-tech-2", crew: "ada/tech" }] };
  const { report } = await run(readStatus, "ada/tech");
  assert.deepEqual(report.problems, [
    {
      code: "wake-server-stale",
      message:
        "the wake server runs a Coordination Kit that is no longer installed; " +
        "reconnect /mcp in the session, or run workspace-kit restart --session ada-tech-2",
      subject: "ada-tech-2",
    },
  ]);
  assert.deepEqual(report.coordination.crews, { "ada/tech": { pendingQuestions: 0, unread: 0 } });
});
