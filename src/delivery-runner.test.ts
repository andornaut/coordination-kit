import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { test } from "vitest";

import { deliveryCheck, deliveryDiagnostics, stopManagedRunner } from "./delivery-runner.ts";
import { reconcileRunner } from "./start.ts";
import type { DkPort } from "./types.ts";

// Real Delivery Kit 29.0.0 output, with Coordination Kit 29.0.0, for one throwaway root at
// /workspace whose app qual at /workspace/app delivers. dk-check-problem and
// dk-runner-start-check-problem ran with loadLimit 0, dk-check-no-apps without delivery-kit.json
// and dk-check-runtime-error at a root without Coordination Kit.
const captured = JSON.parse(
  readFileSync(new URL("testing/delivery-kit.json", import.meta.url), "utf8"),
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

test("check carries Delivery Kit's problems with each app as subject, and a runtime error", () => {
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
  assert.deepEqual(problems("dk-check-no-apps"), [
    {
      code: "apps-none",
      message: "lists no delivery apps: no listed app checkout holds delivery-kit.json",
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
  assert.deepEqual(deliveryCheck({ ...replay("dk-check-runtime-error"), env }, root), {
    error: captured["dk-check-runtime-error"]!.stderr.trim(),
  });
  const report = JSON.parse(captured["dk-check"]!.stdout);
  for (const result of [
    captured["dk-unknown"]!,
    { status: 1, stdout: captured["dk-check"]!.stdout },
    { status: 0, stdout: captured["dk-check-problem"]!.stdout },
    { status: 0, stdout: JSON.stringify({ ...report, ok: false }) },
    { status: 0, stdout: JSON.stringify({ ...report, warnings: undefined }) },
    { status: 0, stdout: JSON.stringify({ ...report, apps: [{ appId: "qual", problems: [] }] }) },
    { status: 0, stdout: JSON.stringify({ ...report, schema: 2 }) },
    { status: 0, stdout: "" },
  ]) {
    assert.ok("error" in deliveryCheck({ dk: () => result, env }, root), result.stdout);
  }
});

test("status reads the runner with idle, notify and its resident version", () => {
  assert.deepEqual(deliveryDiagnostics({ ...replay("dk-status-running"), env }, root), {
    runner: {
      status: "running",
      runnerLockHeld: true,
      loopLockHeld: true,
      idle: true,
      notify: ["ws"],
      identityStatus: "current",
      deliveryKitVersion: "29.0.0",
    },
    apps: [
      { app: "qual", deliveryMode: "scheduled", initialEnabled: true, desiredState: "enabled" },
    ],
  });
  assert.deepEqual(deliveryDiagnostics({ ...replay("dk-status-stopped"), env }, root).runner, {
    status: "not running",
    runnerLockHeld: false,
    loopLockHeld: false,
    idle: true,
    notify: null,
    identityStatus: "absent",
    deliveryKitVersion: null,
  });
  // The resident version counts only for the runner whose identity is current.
  const stale = JSON.parse(captured["dk-status-running"]!.stdout);
  stale.runner.identityStatus = "stale";
  const result = { status: 0, stdout: JSON.stringify(stale), stderr: "" };
  const { runner } = deliveryDiagnostics({ dk: () => result, env }, root);
  assert.deepEqual([runner.identityStatus, runner.deliveryKitVersion], ["stale", null]);
});

test("status reports the last push's CI and deployment, and only known states", () => {
  const status = JSON.parse(captured["dk-status-running"]!.stdout);
  const pushSha = "a".repeat(40);
  const lastDeployedSha = "b".repeat(40);
  const outcome = (delivery: unknown) => {
    status.apps[0].delivery = delivery;
    const result = { status: 0, stdout: JSON.stringify(status), stderr: "" };
    return deliveryDiagnostics({ dk: () => result, env }, root).apps;
  };
  assert.deepEqual(outcome({ pushSha, ci: "superseded", deployment: "skipped", lastDeployedSha }), [
    {
      app: "qual",
      deliveryMode: "scheduled",
      initialEnabled: true,
      desiredState: "enabled",
      outcome: { pushSha, ci: "superseded", deployment: "skipped", lastDeployedSha },
    },
  ]);
  assert.deepEqual(outcome({ pushSha, ci: "success", deployment: "disabled" }), [
    {
      app: "qual",
      deliveryMode: "scheduled",
      initialEnabled: true,
      desiredState: "enabled",
      outcome: { pushSha, ci: "success", deployment: null, lastDeployedSha: null },
    },
  ]);
});

test("status distinguishes configured delivery from persisted runtime controls", () => {
  const status = JSON.parse(captured["dk-status-running"]!.stdout);
  status.apps = [
    {
      appId: "scheduled",
      deliveryMode: "scheduled",
      initialEnabled: true,
      control: { desired: { state: "paused" } },
    },
    {
      appId: "resumed",
      deliveryMode: "one-off",
      initialEnabled: false,
      control: { desired: { state: "enabled" } },
    },
    {
      appId: "unclaimed",
      deliveryMode: "one-off",
      initialEnabled: false,
      control: { desired: null },
    },
    {
      appId: "invalid",
      deliveryMode: "unknown",
      initialEnabled: "false",
      control: { desired: { state: "unknown" } },
    },
  ];
  const result = { status: 0, stdout: JSON.stringify(status), stderr: "" };
  assert.deepEqual(deliveryDiagnostics({ dk: () => result, env }, root).apps, [
    { app: "scheduled", deliveryMode: "scheduled", initialEnabled: true, desiredState: "paused" },
    { app: "resumed", deliveryMode: "one-off", initialEnabled: false, desiredState: "enabled" },
    { app: "unclaimed", deliveryMode: "one-off", initialEnabled: false, desiredState: null },
    { app: "invalid", deliveryMode: null, initialEnabled: null, desiredState: null },
  ]);
});

test("start starts a stopped runner, keeps a running one and reports the refusals", () => {
  const ports = {
    ...replay("dk-status-stopped", "dk-runner-start", "dk-status-running"),
    env,
  };
  assert.deepEqual(reconcileRunner(ports, root, ["ws"]), { pid: 372, action: "started" });
  assert.deepEqual(ports.calls, [
    ["status", "--root", root],
    ["runner", "start", "--root", root, "--notify", "ws"],
    ["status", "--root", root],
  ]);
  assert.deepEqual(reconcileRunner({ ...replay("dk-status-running"), env }, root, ["ws"]), {
    pid: 372,
    action: "kept",
  });
  // A runner that starts between status and runner start makes Delivery Kit refuse.
  assert.deepEqual(
    reconcileRunner({ ...replay("dk-status-stopped", "dk-runner-start-again"), env }, root, ["ws"]),
    {
      action: "blocked",
      reason:
        "Delivery Kit refused to start: a root runner holds the root's locks " +
        "(the root runner is already running; nothing started)",
    },
  );
  // Another refusal, such as Coordination Kit's, names its code.
  const refused = { status: 3, stdout: "", stderr: '{"error":"config-missing"}\n' };
  assert.deepEqual(
    reconcileRunner(
      { dk: (args) => (args[0] === "runner" ? refused : captured["dk-status-stopped"]!), env },
      root,
      ["ws"],
    ),
    {
      action: "blocked",
      reason: 'Delivery Kit refused to start: config-missing ({"error":"config-missing"})',
    },
  );
  // Delivery Kit exits 1 and starts nothing while its root check reports a problem.
  assert.deepEqual(
    reconcileRunner(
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

test("stop accepts the signal and none receipts and reports its problems", () => {
  const signal = replay("dk-runner-stop-signal");
  assert.deepEqual(stopManagedRunner({ ...signal, env }, root), { pid: 372, action: "stopped" });
  assert.deepEqual(signal.calls, [["runner", "stop", "--root", root]]);
  assert.deepEqual(stopManagedRunner({ ...replay("dk-runner-stop-none"), env }, root), {
    action: "already-stopped",
  });
  const receipt = {
    schema: 1,
    locksFree: true,
    method: "none",
    pid: null,
    problems: [
      {
        code: "deploy-receipt-invalid",
        message: "deploy/prepared.json is invalid",
        path: "/workspace/.delivery-kit/apps/qual/bus/deploy/prepared.json",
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
