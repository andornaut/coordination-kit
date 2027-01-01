import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test } from "vitest";

import type { DkPort, ProcessResult } from "../types.ts";
import {
  deliveryCheck,
  deliveryDiagnostics,
  observeDelivery,
  startManagedRunner,
  stopManagedRunner,
  workspaceDk,
} from "./deliveryRunner.ts";

// Delivery Kit output for one throwaway root at
// /workspace whose project qual at /workspace/project delivers. dk-check-problem and
// dk-runner-start-check-problem ran with loadLimit 0, dk-check-no-projects without
// delivery-kit.json and dk-check-kit-missing at a root without Coordination Kit. The reports have the form of
// Delivery Kit 0.38.0.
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
    problems: [],
    warnings: [],
  });
  const problems = (name: string) => deliveryCheck({ ...replay(name), env }, root).problems;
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
  assert.throws(() => problems("dk-check-kit-missing"), {
    message: `${JSON.parse(captured["dk-check-kit-missing"]!.stderr).reason} (kit-missing)`,
  });
  const report = JSON.parse(captured["dk-check"]!.stdout);
  for (const result of [
    captured["dk-unknown"]!,
    { status: 1, stdout: captured["dk-check"]!.stdout },
    { status: 0, stdout: captured["dk-check-problem"]!.stdout },
    { status: 0, stdout: JSON.stringify({ ...report, warnings: undefined }) },
    { status: 0, stdout: JSON.stringify({ ...report, schema: 1 }) },
    { status: 0, stdout: "" },
  ]) {
    assert.throws(() => deliveryCheck({ dk: () => result, env }, root), Error, result.stdout);
  }
});

test("status reads the runner with idle, notify and the version it runs", () => {
  assert.deepEqual(deliveryDiagnostics({ ...replay("dk-status-running"), env }, root), {
    runner: {
      running: true,
      version: "0.38.0",
      idle: true,
      notify: ["ws"],
      identityStatus: "current",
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
    running: false,
    version: null,
    idle: true,
    notify: null,
    identityStatus: "absent",
  });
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
    { ...status, projects: undefined },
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
    assert.equal(observation.runner.running, null);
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
  assert.equal(empty.runner.running, true);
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
    running: null,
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
    { status: 1, stdout: JSON.stringify({ ...status, projects: undefined }), stderr: "" },
    { status: 1, stdout: JSON.stringify({ ...status, runner: {} }), stderr: "" },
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
    assert.equal(observation.runner.running, null);
    assert.equal(observation.partial, undefined);
    assert.deepEqual(observation.projects, []);
  }
});

test("start is one call that starts the runner or keeps it, and reports a refusal", () => {
  const ports = { ...replay("dk-runner-start"), env };
  assert.deepEqual(startManagedRunner(ports, root, ["ws"]), {
    pid: 220,
    action: "started",
    warnings: [],
  });
  assert.deepEqual(ports.calls, [["runner", "start", "--workspace", root, "--notify", "ws"]]);
  const kept = startManagedRunner({ ...replay("dk-runner-start-again"), env }, root, ["ws"]);
  assert.deepEqual([kept.pid, kept.action], [220, "kept"]);
  assert.deepEqual(
    kept.warnings?.map(({ code }) => code),
    ["notify-different"],
  );
  const receipt = JSON.parse(captured["dk-runner-start"]!.stdout);
  for (const [result, reason] of [
    [
      { status: 3, stderr: '{"error":"runner-active","reason":"the runner lock is held"}\n' },
      "failed: the runner lock is held (runner-active)",
    ],
    [
      captured["dk-runner-start-check-problem"]!,
      `failed: ${captured["dk-runner-start-check-problem"]!.stderr.trim()}`,
    ],
    ...[{ schema: 1 }, { pid: null }, { started: undefined }, { warnings: undefined }].map(
      (field) =>
        [
          { status: 0, stdout: JSON.stringify({ ...receipt, ...field }) },
          "printed an unexpected report",
        ] as const,
    ),
  ] as const) {
    assert.deepEqual(startManagedRunner({ dk: () => result, env }, root, ["ws"]), {
      action: "blocked",
      reason: `delivery-kit runner start ${reason}`,
    });
  }
});

test("stop reads whether a runner ran, and reports its problems", () => {
  const signal = replay("dk-runner-stop-signal");
  assert.deepEqual(stopManagedRunner({ ...signal, env }, root), { pid: 220, action: "stopped" });
  assert.deepEqual(signal.calls, [["runner", "stop", "--workspace", root]]);
  assert.deepEqual(stopManagedRunner({ ...replay("dk-runner-stop-none"), env }, root), {
    action: "already-stopped",
  });
  const receipt = {
    schema: 2,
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
  };
  const blocked = { status: 1, stdout: JSON.stringify(receipt), stderr: "" };
  assert.deepEqual(stopManagedRunner({ dk: () => blocked, env }, root), {
    action: "blocked",
    reason:
      "Delivery Kit did not verify an idle stop " +
      "(delivery-kit runner stop failed: qual: deploy/prepared.json is invalid). " +
      "Check delivery-kit status before retrying",
  });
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
