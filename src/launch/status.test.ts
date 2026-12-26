import assert from "node:assert/strict";
import { join } from "node:path";

import { test } from "vitest";

import { runStart } from "./sessions/start.ts";
import { runStatus } from "./status.ts";
import { command } from "./testing/command.ts";
import { crew } from "./testing/coordinationKit.ts";
import { CHANNELS_DIALOG } from "./testing/fakeClaude.ts";
import { writeSettings } from "./testing/settings.ts";
import { codes, id, workspace } from "./testing/workspace.ts";
import type { Ports, ProcessInfo } from "./types.ts";

const readStatus = command(runStatus);
const start = command(runStart);

/** The crew ada/tech with a Codex and a Claude session in one working directory, and ops without any. */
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
const RUNNER = { status: "not running", runnerLockHeld: false };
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
  assert.equal(report.schema, 5);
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
    ck.calls.map(({ name }) => name),
    ["crewList", "crewCheck", "store", "wakesPaused", "workList"],
  );
  const [found] = report.sessions;
  assert.deepEqual(
    [found.name, found.crew, found.lead, found.state, found.group.state],
    ["ada-tech", "ada/tech", true, "live", "verified"],
  );
  assert.deepEqual(Object.keys(found).toSorted(), [
    ...["conversation", "crew", "cwd", "group", "harness", "lead", "mode", "name", "pane"],
    ...["state", "tmuxSession"],
  ]);
  // Without a selection it reports every session, and also the crews without one.
  state.failures = { "ada-tech": "conversation-missing" };
  const every = (await run(readStatus)).report;
  assert.deepEqual(
    every.sessions.map(({ name, state: at }: any) => [name, at]),
    [
      ["ada-tech", "live"],
      ["ada-tech-2", "stopped"],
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
  const fails = (name: "crewCheck") => ({
    coordination: {
      ...ck,
      [name]: () => {
        throw new Error("fixture failure");
      },
    },
  });
  const working = { ...ports, dk };
  for (const [expected, failing] of [
    [[], {}],
    [["crew-check-unavailable"], fails("crewCheck")],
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
  state.store = { status: "absent" };
  assert.equal((await run(readStatus)).report.complete, true);
  state.store = { status: "unavailable", reason: "store-unreadable" };
  const { report } = await run(readStatus, "ada/tech");
  assert.equal(report.complete, false);
  assert.deepEqual(report.coordination, {
    status: "unavailable",
    reason: "store-unreadable",
    crews: { "ada/tech": { pendingQuestions: null, unread: null } },
  });
});

test("status names each setting that a live session does not have, with the restart", async (t) => {
  const { frontend, ports, run, tmuxCalls } = workspace(t, crews);
  ports.dk = dk;
  await run(start, ...CODEX);
  tmuxCalls.length = 0;
  const { process } = frontend("ada-tech");
  const problems = async (change: Partial<ProcessInfo>) => {
    Object.assign(process, { mode: "auto", remoteRequested: true }, change);
    const { report } = await run(readStatus, "--session", "ada-tech");
    assert.equal(report.sessions[0].state, "live");
    return report.problems.map(({ code, message }: any) => [code, message]);
  };
  const restart = "run crew restart --session ada-tech";
  const mode = [
    "settings-not-applied",
    `does not run in the configured auto mode. To apply it, ${restart}`,
  ];
  assert.deepEqual(await problems({}), []);
  assert.deepEqual(await problems({ mode: "bypass" }), [mode]);
  assert.deepEqual(await problems({ mode: null }), [mode]);
  assert.deepEqual(await problems({ remoteRequested: false }), [
    [
      "settings-not-applied",
      `is not connected to the Codex control socket. To connect it, ${restart}`,
    ],
  ]);
  assert.deepEqual(tmuxCalls, [], "status leaves tmux alone");
});

test("status names a Claude session without Remote Control, which a restart applies", async (t) => {
  const { root, run } = workspace(t, crews);
  await run(start, "--harness", "claude");
  const harnesses = { claude: { remoteControl: true } };
  writeSettings(root, { tmuxSessionSuffix: "fixture", harnesses });
  const { report } = await run(readStatus, "--session", "ada-tech-2");
  assert.deepEqual(report.problems, [
    {
      code: "settings-not-applied",
      message:
        "runs without Remote Control, which the launch settings turn on. To apply it, " +
        "run crew restart --session ada-tech-2",
      subject: "ada-tech-2",
    },
  ]);
});

test("a session whose pane is dead or an idle shell is stopped, and its pane is reported", async (t) => {
  const { frontend, run } = workspace(t, crews);
  await run(start, ...CODEX);
  frontend("ada-tech").exit();
  for (const pane of [{ dead: true }, { dead: false, shell: true }]) {
    Object.assign(frontend("ada-tech").pane, pane);
    // eslint-disable-next-line no-await-in-loop
    const [found] = (await run(readStatus, "--session", "ada-tech")).report.sessions;
    assert.deepEqual([found.state, found.pane], ["stopped", "%1"]);
    assert.ok(!("shell" in found));
  }
});

test("status names the start of what is stopped, and how to open what waits for the user", async (t) => {
  const { frontend, root, run, state } = workspace(t, crews);
  const cli = join(root, "node_modules/@andornaut/coordination-kit/dist/cli.js");
  const command = `node ${cli} --root ${root} crew start`;
  const next = async (...args: string[]) => (await run(readStatus, ...args)).report.next;
  await run(start);
  assert.deepEqual(await next(), []);
  state.paused = true;
  assert.deepEqual(await next(), [command]);
  state.paused = false;
  frontend("ada-tech-2").dialog = "Do you trust the files in this folder?";
  const attach =
    "tmux attach -t claude-fixture (inside tmux: tmux switch-client -t claude-fixture)";
  assert.deepEqual(await next(), [attach]);
  frontend("ada-tech").exit();
  assert.deepEqual(await next(), [command, attach]);
  assert.deepEqual(await next("--session", "ada-tech-2"), [attach]);
});

test("status names the command that goes on at each prompt", async (t) => {
  const { frontend, run } = workspace(t, crews);
  await run(start, "--harness", "claude");
  const command = "crew start --session ada-tech-2";
  for (const [dialog, reason] of [
    [
      "Do you trust the files in this folder?",
      `Directory-trust prompt is waiting for the user. Run ${command}`,
    ],
    [CHANNELS_DIALOG, `The development-channels prompt is waiting for the user. Run ${command}`],
    [
      "❯ 1. Yes\n  2. No",
      `An unrecognized prompt is waiting for the user. Answer it in the pane, then run ${command}`,
    ],
    [
      "This conversation is archived",
      "The conversation is archived, and Codex asks the user whether to unarchive it. " +
        `Answer it in the pane, then run ${command}`,
    ],
  ]) {
    frontend("ada-tech-2").dialog = dialog!;
    // eslint-disable-next-line no-await-in-loop
    const { report } = await run(readStatus, "--session", "ada-tech-2");
    assert.equal(report.problems[0].message, reason);
  }
  // What start cannot answer itself needs the user first.
  frontend("ada-tech-2").dialog = "Do you trust the files in this folder?";
  assert.equal(
    (await run(start)).report.problems[0].message,
    `Directory-trust prompt is waiting for the user. Answer it in the pane, then run ${command}`,
  );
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
    configuredBy: [`${join(root, "coordination-kit.json")}/launch/delivery`],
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
        nextDelivery: null,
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
  state.store = { staleServers: [{ session: "ada-tech-2" }] };
  const { report } = await run(readStatus, "ada/tech");
  assert.deepEqual(report.problems, [
    {
      code: "wake-server-stale",
      message:
        "the wake server runs a version of the kit that is no longer installed; " +
        "reconnect /mcp in the session, or run crew restart --session ada-tech-2",
      subject: "ada-tech-2",
    },
  ]);
  assert.deepEqual(report.coordination.crews, { "ada/tech": { pendingQuestions: 0, unread: 0 } });
});

test("status counts the open questions and unread messages of each crew", async (t) => {
  const { run, state } = workspace(t, crews);
  state.paused = true;
  state.store = {
    pendingQuestions: [{ crew: "ada/tech", session: "ada-tech" }],
    unread: [{ to: "ada/tech" }, { to: "ada/tech" }],
    staleServers: [{ session: "left" }],
  };
  const { report } = await run(readStatus);
  assert.deepEqual(report.wakes, { paused: true });
  assert.deepEqual(report.coordination.crews, {
    "ada/tech": { pendingQuestions: 1, unread: 2 },
    ops: { pendingQuestions: 0, unread: 0 },
  });
  assert.deepEqual(codes(report), []);
});
