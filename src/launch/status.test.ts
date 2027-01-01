import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { test } from "vitest";

import { readUserConfig } from "../core/configuration/userConfig.ts";
import { writeUserConfig } from "../core/testFixtures.ts";
import { observeDelivery } from "./delivery/deliveryRunner.ts";
import { runStart } from "./sessions/start.ts";
import { withWorkspaceLifecycle } from "./sessions/workspaceLifecycle.ts";
import { observeStatus } from "./status.ts";
import { command } from "./testing/command.ts";
import { role } from "./testing/coordinationKit.ts";
import { CHANNELS_DIALOG } from "./testing/fakeClaude.ts";
import { installKit } from "./testing/installedKit.ts";
import { writeSettings } from "./testing/settings.ts";
import { codes, id, workspace } from "./testing/workspace.ts";
import type { ProcessInfo } from "./types.ts";
import { workspaceLayout } from "./workspace.ts";

const readStatus = command(observeStatus);
const start = command(runStart);

/**
 * The role ada/tech with a Codex and a Claude session in one working directory, and ops without
 * any.
 */
const roles = (root: string) => [
  role(
    "ada/tech",
    { cwd: join(root, "ada") },
    { conversation: id(1) },
    { harness: "claude", conversation: id(2) },
  ),
  role("ops", { cwd: root }),
];
const CODEX = ["--harness", "codex"];
const RUNNER = {
  running: false,
  version: null,
  idle: true,
  notify: null,
  identityStatus: "absent",
};

test("status observes the selected sessions with their groups, and asks nothing else", async (t) => {
  const { ck, ports, run } = workspace(t, roles);
  ports.dk = () => assert.fail("a workspace without delivery calls no Delivery Kit");
  await run(start, "ada/tech", ...CODEX);
  ck.calls.length = 0;
  const { report } = await run(readStatus, "--name", "ada-tech");
  assert.deepEqual(report.problems, []);
  assert.deepEqual([report.runner, report.deliveries], [null, []]);
  assert.deepEqual(
    ck.calls.map(({ name }) => name),
    ["sessionList"],
  );
  const [found] = report.sessions;
  assert.deepEqual(
    [found.name, found.address, found.lead, found.state, found.group.state],
    ["ada-tech", "ada/tech", true, "live", "verified"],
  );
  assert.deepEqual(Object.keys(found).toSorted(), [
    ...["address", "conversation", "cwd", "group", "harness", "lead", "mode", "name", "pane"],
    ...["state", "tmuxSession"],
  ]);
  // Without a selection it reports every session.
  assert.deepEqual(
    (await run(readStatus)).report.sessions.map(({ name, state: at }: any) => [name, at]),
    [
      ["ada-tech", "live"],
      ["ada-tech-2", "stopped"],
    ],
  );
});

test("sessions whose panes or processes cannot be read are unknown, with one problem", async (t) => {
  const { ports, run } = workspace(t, roles);
  await run(start, ...CODEX);
  const working = { ...ports };
  const fail = () => {
    throw new Error("fixture failure");
  };
  for (const broken of [{ panes: fail }, { processes: fail }]) {
    Object.assign(ports, working, broken);
    // eslint-disable-next-line no-await-in-loop
    const { report } = await run(readStatus);
    assert.deepEqual(
      report.sessions.map(({ group, reason, state }: any) => [state, reason, group]),
      report.sessions.map(() => ["unknown", "fixture failure", undefined]),
    );
    assert.deepEqual(report.problems, [
      { code: "tmux-unavailable", message: "fixture failure", subject: "tmux" },
    ]);
  }
});

test("a session in a terminal of the user is live without a pane and no problem", async (t) => {
  const { frontend, ports, run } = workspace(t, roles);
  await run(start, ...CODEX);
  const { process } = frontend("ada-tech");
  Object.assign(ports, { panes: () => [], processes: () => [process] });
  const { report } = await run(readStatus, "--name", "ada-tech");
  const [{ pane, state }] = report.sessions;
  assert.deepEqual([state, pane, report.problems], ["live", undefined, []]);
});

test("status names each setting that a live session does not have, with the restart", async (t) => {
  const { frontend, run, tmuxCalls } = workspace(t, roles);
  await run(start, ...CODEX);
  tmuxCalls.length = 0;
  const { process } = frontend("ada-tech");
  const problems = async (change: Partial<ProcessInfo>) => {
    Object.assign(process, { mode: "auto", remoteRequested: true }, change);
    const { report } = await run(readStatus, "--name", "ada-tech");
    assert.equal(report.sessions[0].state, "live");
    return report.problems.map(({ code, message }: any) => [code, message]);
  };
  const restart = "run session restart ada/tech --harness codex";
  const mode = [
    "settings-not-applied",
    `does not run in auto mode, the default. To apply it, ${restart}`,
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

test("status applies the user's defaults, and names their file", async (t) => {
  const { frontend, run } = workspace(t, roles);
  await run(start, ...CODEX);
  const { path } = readUserConfig();
  writeUserConfig({ launch: { mode: "bypass" } });
  Object.assign(frontend("ada-tech").process, { mode: "auto", remoteRequested: true });
  const { report } = await run(readStatus, "--name", "ada-tech");
  assert.equal(report.problems[0].code, "settings-not-applied");
  assert.ok(
    report.problems[0].message.startsWith(`does not run in bypass mode, which ${path} sets. `),
  );
});

test("status names a Claude session without Remote Control, which a restart applies", async (t) => {
  const { root, run } = workspace(t, roles);
  await run(start, "--harness", "claude");
  const harnesses = { claude: { remoteControl: true } };
  writeSettings(root, { harnesses });
  const { report } = await run(readStatus, "--name", "ada-tech-2");
  assert.deepEqual(report.problems, [
    {
      code: "settings-not-applied",
      message:
        "runs without Remote Control, which coordination-kit.json turns on. To apply it, " +
        "run session restart ada/tech --harness claude",
      subject: "ada/tech (claude)",
    },
  ]);
});

test("a session whose pane is dead or an idle shell is stopped, and its pane is reported", async (t) => {
  const { frontend, run } = workspace(t, roles);
  await run(start, ...CODEX);
  frontend("ada-tech").exit();
  for (const pane of [{ dead: true }, { dead: false, shell: true }]) {
    Object.assign(frontend("ada-tech").pane, pane);
    // eslint-disable-next-line no-await-in-loop
    const [found] = (await run(readStatus, "--name", "ada-tech")).report.sessions;
    assert.deepEqual([found.state, found.pane], ["stopped", "%1"]);
    assert.ok(!("shell" in found));
  }
});

test("status names how to open what waits for the user", async (t) => {
  const { frontend, run } = workspace(t, roles);
  const open = async () => (await run(readStatus)).report.open;
  await run(start);
  assert.deepEqual(await open(), []);
  frontend("ada-tech-2").dialog = "Do you trust the files in this folder?";
  assert.deepEqual(await open(), [
    "tmux attach -t claude (inside tmux: tmux switch-client -t claude)",
  ]);
});

test("status leaves out what a command that changes sessions causes, while it holds the lock", async (t) => {
  const { frontend, root, run } = workspace(t, roles);
  await run(start);
  frontend("ada-tech-2").dialog = "Do you trust the files in this folder?";
  const seen = async () => {
    const { changing, open, problems, sessions } = (await run(readStatus)).report;
    const { reason, state } = sessions.find(({ name }: any) => name === "ada-tech-2");
    return [changing, open.length, problems.map(({ code }: any) => code), state, Boolean(reason)];
  };
  const alone = [false, 1, ["session-blocked"], "blocked", true];
  assert.deepEqual(await seen(), alone);
  const during = await withWorkspaceLifecycle(workspaceLayout({ root }), seen);
  assert.deepEqual(during, [true, 0, [], "blocked", false]);
  assert.deepEqual(await seen(), alone);
});

test("status names the command that goes on at each prompt", async (t) => {
  const { frontend, run } = workspace(t, roles);
  await run(start, "--harness", "claude");
  const command = "session start ada/tech --harness claude";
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
    const { report } = await run(readStatus, "--name", "ada-tech-2");
    assert.equal(report.problems[0].message, reason);
  }
  // What start cannot answer itself needs the user first.
  frontend("ada-tech-2").dialog = "Do you trust the files in this folder?";
  assert.equal(
    (await run(start)).report.problems[0].message,
    `Directory-trust prompt is waiting for the user. Answer it in the pane, then run ${command}`,
  );
});

test("status reports the workspace's delivery runner and each project's last outcome", async (t) => {
  const { ports, root, run } = workspace(t, roles, { delivery: { managed: true } });
  const calls: string[][] = [];
  const pushSha = "a".repeat(40);
  const lastDeployedSha = "b".repeat(40);
  const delivery = { pushSha, ci: "success", deployment: "pending", lastDeployedSha };
  let runner: object = RUNNER;
  let projects: unknown = [{ projectId: "ada", delivery }];
  let exit = 0;
  let stderr = "";
  ports.dk = (args) => {
    calls.push(args);
    return { status: exit, stdout: JSON.stringify({ schema: 2, runner, projects }), stderr };
  };
  const { report } = await run(readStatus);
  assert.deepEqual(report.problems, []);
  assert.deepEqual(calls, [["status", "--workspace", root]]);
  assert.deepEqual(report.runner, RUNNER);
  assert.deepEqual(report.deliveries, [
    {
      project: "ada",
      deliveryMode: null,
      desiredState: null,
      nextDelivery: null,
      outcome: delivery,
    },
  ]);

  exit = 1;
  stderr = "project source unavailable";
  const partial = (await run(readStatus)).report;
  const partialReason = "delivery-kit status failed: project source unavailable";
  assert.deepEqual(partial.runner, { running: null, reason: partialReason });
  assert.deepEqual(partial.deliveries, report.deliveries);
  assert.deepEqual(partial.problems, [
    { code: "delivery-unavailable", message: partialReason, subject: "delivery-kit" },
  ]);

  // A validated empty report is not the same as no report.
  projects = [];
  const empty = (await run(readStatus)).report;
  assert.deepEqual(empty.deliveries, []);
  assert.equal(empty.problems[0]?.code, "delivery-unavailable");

  projects = [{}];
  const malformed = (await run(readStatus)).report;
  assert.deepEqual(malformed.deliveries, null);
  assert.equal(malformed.problems[0]?.code, "delivery-unavailable");

  exit = 0;
  stderr = "";
  runner = {};
  const reason = "Delivery Kit status did not describe the runner";
  const failed = (await run(readStatus)).report;
  assert.deepEqual([failed.runner, failed.deliveries], [{ running: null, reason }, null]);
  assert.deepEqual(failed.problems, [
    { code: "delivery-unavailable", message: reason, subject: "delivery-kit" },
  ]);
});

test("status waits a bounded time for Delivery Kit", async (t) => {
  const { root } = workspace(t, roles);
  const cli = installKit(root, "delivery-kit", "0.38.0");
  writeFileSync(cli, "setInterval(() => {}, 1000);");
  const { runner } = await observeDelivery({ env: {} }, root, 300);
  assert.deepEqual(runner, {
    running: null,
    reason: "delivery-kit status failed: no answer within 300 ms",
  });
});

test("status reports an installed Delivery Kit that does not fit, with and without delivery", async (t) => {
  const { ports, root, run } = workspace(t, roles);
  installKit(root, "delivery-kit", "0.1.0");
  const { report } = await run(readStatus);
  assert.deepEqual(codes(report), ["kit-unsupported"]);
  assert.equal(report.runner, null);
  writeSettings(root, { delivery: { managed: true } });
  ports.dk = () => ({ status: 0, stdout: '{"schema":1}' });
  const managed = (await run(readStatus)).report;
  assert.deepEqual(codes(managed), ["kit-unsupported", "delivery-unavailable"]);
});
