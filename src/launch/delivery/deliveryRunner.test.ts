import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test } from "vitest";

import { RUNNER, runnerPorts, RUNNING, START_RECEIPT, STOPPED } from "../testing/deliveryKit.ts";
import type { DkPort, ProcessResult } from "../types.ts";
import {
  deliveryCheck,
  deliveryDiagnostics,
  observeDelivery,
  runnerVerified,
  startManagedRunner,
  stopManagedRunner,
  workspaceDk,
} from "./deliveryRunner.ts";

// Real Delivery Kit 31.0.0 output, with Coordination Kit 32.2.0, for one throwaway root at
// /workspace whose project qual at /workspace/project delivers. dk-check-problem and
// dk-runner-start-check-problem ran with loadLimit 0, dk-check-no-projects without
// delivery-kit.json and dk-check-kit-missing at a root without Coordination Kit.
const captured = JSON.parse(
  readFileSync(new URL("../testing/delivery-kit.json", import.meta.url), "utf8"),
) as Record<string, { status: number; stdout: string; stderr: string }>;
const root = "/workspace";
const env = { PATH: "/bin" };

function replay(...names: string[]): { calls: string[][]; dk: DkPort } {
  const calls: string[][] = [];
  return {
    calls,
    dk: (args) => {
      calls.push(args);
      const name = names.shift();
      assert.ok(name, `unexpected Delivery Kit call: ${args.join(" ")}`);
      return captured[name]!;
    },
  };
}

test("check carries Delivery Kit's problems with each project as subject, and a runtime error", () => {
  const passed = deliveryCheck({ ...replay("dk-check"), env }, root);
  assert.deepEqual(passed, {
    report: JSON.parse(captured["dk-check"]!.stdout),
    problems: [],
    warnings: [],
  });
  const problems = (name: string) => {
    const check = deliveryCheck({ ...replay(name), env }, root);
    return "error" in check ? check : check.problems;
  };
  assert.deepEqual(problems("dk-check-no-projects"), [
    {
      code: "projects-none",
      message: "lists no delivery projects: no listed app checkout holds delivery-kit.json",
      path: "/workspace",
    },
  ]);
  assert.deepEqual(problems("dk-check-problem"), [
    {
      code: "config-invalid",
      message: "/loadLimit: must be a number above 0",
      subject: "qual",
      path: "/workspace/app/delivery-kit.json",
    },
  ]);
  assert.deepEqual(deliveryCheck({ ...replay("dk-check-kit-missing"), env }, root), {
    error: `${JSON.parse(captured["dk-check-kit-missing"]!.stderr).reason} (kit-missing)`,
  });
  const report = JSON.parse(captured["dk-check"]!.stdout);
  for (const result of [
    captured["dk-unknown"]!,
    { status: 1, stdout: captured["dk-check"]!.stdout },
    { status: 0, stdout: captured["dk-check-problem"]!.stdout },
    { status: 0, stdout: JSON.stringify({ ...report, ok: false }) },
    { status: 0, stdout: JSON.stringify({ ...report, warnings: undefined }) },
    {
      status: 0,
      stdout: JSON.stringify({ ...report, projects: [{ projectId: "qual", problems: [] }] }),
    },
    { status: 0, stdout: JSON.stringify({ ...report, schema: 2 }) },
    { status: 0, stdout: "" },
  ]) {
    assert.ok("error" in deliveryCheck({ dk: () => result, env }, root), result.stdout);
  }
});

test("status reads the runner with idle, notify and the version it runs", () => {
  assert.deepEqual(deliveryDiagnostics({ ...replay("dk-status-running"), env }, root), {
    runner: {
      status: "running",
      runnerLockHeld: true,
      idle: true,
      notify: ["ws"],
      identityStatus: "current",
      deliveryKitVersion: "31.0.0",
    },
    projects: [
      {
        project: "qual",
        deliveryMode: "scheduled",
        desiredState: "enabled",
        nextDelivery: "2027-01-01T00:00:00Z",
      },
    ],
  });
  assert.deepEqual(deliveryDiagnostics({ ...replay("dk-status-stopped"), env }, root).runner, {
    status: "not running",
    runnerLockHeld: false,
    idle: true,
    notify: null,
    identityStatus: "absent",
    deliveryKitVersion: null,
  });
  // The version counts only for the root runner whose identity is current.
  const stale = JSON.parse(captured["dk-status-running"]!.stdout);
  stale.runner.identityStatus = "stale";
  const result = { status: 0, stdout: JSON.stringify(stale), stderr: "" };
  const { runner } = deliveryDiagnostics({ dk: () => result, env }, root);
  assert.deepEqual([runner.identityStatus, runner.deliveryKitVersion], ["stale", null]);
  // A malformed notify is not passed on.
  for (const notify of ["ws", [1]]) {
    stale.runner.notify = notify;
    const malformed = { status: 0, stdout: JSON.stringify(stale) };
    assert.equal(deliveryDiagnostics({ dk: () => malformed, env }, root).runner.notify, null);
  }
});

test("status reports the last push's CI and deployment, and only known states", () => {
  const status = JSON.parse(captured["dk-status-running"]!.stdout);
  const pushSha = "a".repeat(40);
  const lastDeployedSha = "b".repeat(40);
  const outcome = (delivery: unknown) => {
    status.projects[0].delivery = delivery;
    const result = { status: 0, stdout: JSON.stringify(status), stderr: "" };
    return deliveryDiagnostics({ dk: () => result, env }, root).projects;
  };
  assert.deepEqual(outcome({ pushSha, ci: "superseded", deployment: "skipped", lastDeployedSha }), [
    {
      project: "qual",
      deliveryMode: "scheduled",
      desiredState: "enabled",
      nextDelivery: "2027-01-01T00:00:00Z",
      outcome: { pushSha, ci: "superseded", deployment: "skipped", lastDeployedSha },
    },
  ]);
  assert.deepEqual(outcome({ pushSha, ci: "success", deployment: "disabled" }), [
    {
      project: "qual",
      deliveryMode: "scheduled",
      desiredState: "enabled",
      nextDelivery: "2027-01-01T00:00:00Z",
      outcome: { pushSha, ci: "success", deployment: null, lastDeployedSha: null },
    },
  ]);
});

test("status distinguishes configured delivery from persisted runtime controls", () => {
  const status = JSON.parse(captured["dk-status-running"]!.stdout);
  status.projects = [
    {
      projectId: "scheduled",
      deliveryMode: "scheduled",
      control: { desired: { state: "paused" } },
    },
    {
      projectId: "resumed",
      headSkipped: "gate-failed",
      deliveryMode: "one-off",
      control: { desired: { state: "enabled" } },
    },
    {
      projectId: "unclaimed",
      headSkipped: "pushed",
      deliveryMode: "one-off",
      control: { desired: null },
    },
    {
      projectId: "invalid",
      deliveryMode: "unknown",
      control: { desired: { state: "unknown" } },
    },
  ];
  const result = { status: 0, stdout: JSON.stringify(status), stderr: "" };
  assert.deepEqual(deliveryDiagnostics({ dk: () => result, env }, root).projects, [
    {
      project: "scheduled",
      deliveryMode: "scheduled",
      desiredState: "paused",
      nextDelivery: null,
    },
    {
      project: "resumed",
      deliveryMode: "one-off",
      desiredState: "enabled",
      nextDelivery: null,
      gateFailed: true,
    },
    {
      project: "unclaimed",
      deliveryMode: "one-off",
      desiredState: null,
      nextDelivery: null,
    },
    {
      project: "invalid",
      deliveryMode: null,
      desiredState: null,
      nextDelivery: null,
    },
  ]);
});

test("status refuses a missing or malformed projects report", () => {
  const status = JSON.parse(captured["dk-status-running"]!.stdout);
  const reports: unknown[] = [
    { runner: status.runner },
    { ...status, projects: null },
    { ...status, projects: {} },
    { ...status, projects: [null] },
    { ...status, projects: [{}] },
    { ...status, projects: [{ projectId: 7 }] },
  ];
  for (const report of reports) {
    const observation = deliveryDiagnostics(
      { dk: () => ({ status: 0, stdout: JSON.stringify(report) }), env },
      root,
    );
    assert.equal(observation.runner.status, "unavailable");
    assert.match(String(observation.runner.reason), /project/);
    assert.deepEqual(observation.projects, []);
  }
  const empty = deliveryDiagnostics(
    {
      dk: () => ({ status: 0, stdout: JSON.stringify({ ...status, projects: [] }) }),
      env,
    },
    root,
  );
  assert.equal(empty.runner.status, "running");
  assert.deepEqual(empty.projects, []);
});

test("read-only status retains only a fully valid exit-1 partial report", async () => {
  const status = JSON.parse(captured["dk-status-running"]!.stdout);
  status.projects = [
    {
      projectId: "partial",
      deliveryMode: "future",
      control: { desired: { state: "future" } },
    },
  ];
  const report: ProcessResult = {
    status: 1,
    stdout: JSON.stringify(status),
    stderr: "source unavailable",
  };
  const partial = await observeDelivery({ dk: () => report, env }, root, 300);
  assert.deepEqual(partial.runner, {
    status: "unavailable",
    reason: "delivery-kit status failed: source unavailable",
  });
  assert.equal(partial.partial, true);
  assert.deepEqual(partial.projects, [
    { project: "partial", deliveryMode: null, desiredState: null, nextDelivery: null },
  ]);

  const invalid: ProcessResult[] = [
    { status: 2, stdout: JSON.stringify(status), stderr: "" },
    { status: 1, stdout: "", stderr: "no report" },
    { status: 1, stdout: "{", stderr: "" },
    { status: 1, stdout: JSON.stringify({ runner: status.runner }), stderr: "" },
    { status: 1, stdout: JSON.stringify({ runner: {}, projects: [] }), stderr: "" },
    {
      status: 1,
      stdout: JSON.stringify({ ...status, projects: [{ projectId: "valid" }, {}] }),
      stderr: "",
    },
    {
      status: 1,
      stdout: JSON.stringify(status),
      stderr: "",
      error: new Error("spawn failed"),
    },
  ];
  const observations = await Promise.all(
    invalid.map((result) => observeDelivery({ dk: () => result, env }, root, 300)),
  );
  for (const observation of observations) {
    assert.equal(observation.runner.status, "unavailable");
    assert.equal(observation.partial, undefined);
    assert.deepEqual(observation.projects, []);
  }
});

test("start starts a stopped runner, keeps a running one and reports the refusals", () => {
  const ports = {
    ...replay("dk-status-stopped", "dk-runner-start", "dk-status-running"),
    env,
  };
  assert.deepEqual(startManagedRunner(ports, root, ["ws"]), { pid: 220, action: "started" });
  assert.deepEqual(ports.calls, [
    ["status", "--workspace", root],
    ["runner", "start", "--workspace", root, "--notify", "ws"],
    ["status", "--workspace", root],
  ]);
  // A runner is kept also while it delivers.
  const busy = JSON.parse(captured["dk-status-running"]!.stdout);
  busy.runner.idle = false;
  for (const running of [captured["dk-status-running"]!, { stdout: JSON.stringify(busy) }]) {
    const dk: DkPort = (args) => {
      assert.equal(args[0], "status");
      return { status: 0, stdout: running.stdout };
    };
    assert.deepEqual(startManagedRunner({ dk, env }, root, ["ws"]), { pid: 220, action: "kept" });
  }
  // A runner that starts between status and runner start makes Delivery Kit refuse.
  assert.deepEqual(
    startManagedRunner({ ...replay("dk-status-stopped", "dk-runner-start-again"), env }, root, [
      "ws",
    ]),
    {
      action: "blocked",
      reason:
        "Delivery Kit refused to start: a root runner holds the root's lock " +
        "(the root runner is already running; nothing started)",
    },
  );
  // Another refusal, such as Coordination Kit's, names its code.
  const refused = { status: 3, stdout: "", stderr: '{"error":"config-missing"}\n' };
  assert.deepEqual(
    startManagedRunner(
      { dk: (args) => (args[0] === "runner" ? refused : captured["dk-status-stopped"]!), env },
      root,
      ["ws"],
    ),
    {
      action: "blocked",
      reason: "Delivery Kit refused to start: config-missing",
    },
  );
  // Delivery Kit exits 1 and starts nothing while its root check reports a problem.
  assert.deepEqual(
    startManagedRunner(
      { ...replay("dk-status-stopped", "dk-runner-start-check-problem"), env },
      root,
      ["ws"],
    ),
    {
      action: "blocked",
      reason: `delivery-kit runner start failed: ${captured["dk-runner-start-check-problem"]!.stderr.trim()}`,
    },
  );
});

test("start and verification require exit 0 when status prints a report", () => {
  const stopped = captured["dk-status-stopped"]!.stdout;
  const running = captured["dk-status-running"]!.stdout;
  for (const status of [1, 2]) {
    const calls: string[][] = [];
    const dk: DkPort = (args) => {
      calls.push(args);
      return { status, stdout: stopped, stderr: "partial status" };
    };
    const started = startManagedRunner({ dk, env }, root, ["ws"]);
    assert.equal(started.action, "blocked");
    assert.match(String(started.reason), /delivery-kit status failed: partial status/);
    assert.equal(calls.length, 1);
    assert.throws(
      () =>
        runnerVerified(
          { dk: () => ({ status, stdout: running, stderr: "partial status" }), env },
          root,
          220,
        ),
      /delivery-kit status failed: partial status/,
    );
  }
});

test("startup verification requires exit 0 when status prints a report", () => {
  const replies = [
    captured["dk-status-stopped"]!,
    captured["dk-runner-start"]!,
    {
      status: 1,
      stdout: captured["dk-status-running"]!.stdout,
      stderr: "partial status",
    },
  ];
  const calls: string[][] = [];
  const dk: DkPort = (args) => {
    calls.push(args);
    return replies.shift()!;
  };
  const result = startManagedRunner({ dk, env }, root, ["ws"]);
  assert.equal(result.action, "blocked");
  assert.match(String(result.reason), /delivery-kit status failed: partial status/);
  assert.equal(calls.length, 3);
});

test("stop accepts the signal and none receipts and reports its problems", () => {
  const signal = replay("dk-runner-stop-signal");
  assert.deepEqual(stopManagedRunner({ ...signal, env }, root), { pid: 220, action: "stopped" });
  assert.deepEqual(signal.calls, [["runner", "stop", "--workspace", root]]);
  assert.deepEqual(stopManagedRunner({ ...replay("dk-runner-stop-none"), env }, root), {
    action: "already-stopped",
  });
  const receipt = {
    schema: 1,
    method: "none",
    pid: null,
    problems: [
      {
        code: "deploy-receipt-invalid",
        message: "deploy/prepared.json is invalid",
        path: "/workspace/.delivery-kit/projects/qual/bus/deploy/prepared.json",
        subject: "qual",
      },
    ],
    stopped: false,
    warnings: [],
  };
  const blocked = { status: 1, stdout: JSON.stringify(receipt), stderr: "" };
  assert.deepEqual(stopManagedRunner({ dk: () => blocked, env }, root), {
    action: "blocked",
    reason:
      "Delivery Kit did not verify an idle stop (qual: deploy/prepared.json is invalid). " +
      "Check delivery-kit status before retrying",
  });
});

test("startup refuses ambiguous lock state before spawning", () => {
  for (const status of [
    { ...RUNNER, identity: null },
    { ...RUNNER, identityStatus: "unattested" },
    { ...RUNNER, identityStatus: "stale", runnerLockHeld: false },
    { ...STOPPED.runner, runnerLockHeld: undefined },
    { ...STOPPED.runner, status: "running" },
    // Delivery Kit reports status and no running boolean.
    { ...STOPPED.runner, status: undefined, running: false },
  ]) {
    const ports = runnerPorts([{ runner: status }]);
    assert.equal(startManagedRunner(ports, root, ["ws"]).action, "blocked");
    assert.equal(ports.calls.length, 1);
  }
});

test("startup requires an exact receipt and the same running PID with its lock", () => {
  const scenarios: [unknown, unknown, RegExp][] = [
    [{ ...START_RECEIPT, started: false }, RUNNING, /exact startup receipt/],
    [{ ...START_RECEIPT, method: "other" }, RUNNING, /exact startup receipt/],
    [START_RECEIPT, { projects: [] }, /did not describe the runner/],
    [START_RECEIPT, { runner: { ...RUNNER, identity: { pid: 5152 } } }, /PID differs/],
    [START_RECEIPT, { runner: { ...RUNNER, runnerLockHeld: false } }, /runner lock/],
    [
      START_RECEIPT,
      { runner: { ...RUNNER, identityStatus: "unattested" } },
      /identity is not current/,
    ],
  ];
  for (const [startReceipt, status, reason] of scenarios) {
    const ports = runnerPorts([STOPPED, startReceipt, status]);
    const result = startManagedRunner(ports, root, ["ws"]);
    assert.equal(result.action, "blocked");
    assert.match(String(result.reason), reason);
    assert.ok(ports.calls.length <= 3, "startup must never retry on ambiguity");
  }
});

test("Delivery Kit runs from the workspace root install and a missing install fails the call", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "delivery-kit-"));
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
  const result = dk(["status", "--workspace", dir], {});
  assert.deepEqual(JSON.parse(String(result.stdout)), [
    "--format",
    "json",
    ...["status", "--workspace", dir],
  ]);
});

test("a status that fails without an error message gives the problems of its report", async () => {
  const status = JSON.parse(captured["dk-status-running"]!.stdout);
  const broken = { code: "config-unreadable", message: "/w/delivery-kit.json: invalid JSON" };
  status.projects = [{ projectId: "ada", problems: [broken] }];
  const report = { status: 1, stdout: JSON.stringify(status), stderr: "" };
  const { runner } = await observeDelivery({ dk: () => report, env }, root, 300);
  assert.equal(
    (runner as { reason?: string }).reason,
    "delivery-kit status failed: /w/delivery-kit.json: invalid JSON",
  );
});
