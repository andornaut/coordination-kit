import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { test } from "vitest";

import {
  deliveryCheck,
  deliveryDiagnostics,
  rootRunner,
  stopManagedRunner,
} from "./delivery-runner.ts";
import { reconcileRunner } from "./start.ts";
import type { DkPort } from "./types.ts";

// Real Delivery Kit 18.0.0 output for one throwaway root at /workspace, captured from
// check, status, start and stop.
const captured = JSON.parse(
  readFileSync(new URL("testing/delivery-kit-18.json", import.meta.url), "utf8"),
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

test("check accepts the Delivery Kit 18 reports and reports a runtime error (exit 1)", () => {
  assert.equal(deliveryCheck({ ...replay("dk-check"), env }, root).ok, true);
  assert.deepEqual(deliveryCheck({ ...replay("dk-check-no-apps"), env }, root), {
    schema: 1,
    apps: [],
    ok: false,
    problems: ["/workspace lists no delivery apps: no listed app checkout holds delivery-kit.json"],
  });
  assert.deepEqual(deliveryCheck({ ...replay("dk-check-runtime-error"), env }, root), {
    error: captured["dk-check-runtime-error"]!.stderr.trim(),
  });
  for (const result of [
    captured["dk-unknown"]!,
    { status: 1, stdout: captured["dk-check"]!.stdout },
    { status: 0, stdout: "" },
  ]) {
    assert.ok("error" in deliveryCheck({ dk: () => result, env }, root));
  }
});

test("status reads the Delivery Kit 18 runner with idle and notify and no drained", () => {
  assert.deepEqual(deliveryDiagnostics({ ...replay("dk-status-running"), env }, root), {
    runner: {
      status: "running",
      runnerLockHeld: true,
      loopLockHeld: true,
      idle: true,
      notify: ["ws"],
      identityStatus: "current",
      deliveryKitVersion: "18.0.0",
    },
    apps: [{ app: "qual" }],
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
  assert.equal("drained" in rootRunner(JSON.parse(captured["dk-status-running"]!.stdout)), false);
});

test("status reports a superseded CI watch and deployment", () => {
  const status = JSON.parse(captured["dk-status-running"]!.stdout);
  const pushSha = "a".repeat(40);
  status.apps[0].delivery = { push_sha: pushSha, ci: "superseded", deployment: "superseded" };
  const result = { status: 0, stdout: JSON.stringify(status), stderr: "" };
  assert.deepEqual(deliveryDiagnostics({ dk: () => result, env }, root).apps, [
    {
      app: "qual",
      outcome: { pushSha, ci: "superseded", deployment: "superseded", lastDeployedSha: null },
    },
  ]);
});

test("start starts a stopped runner, keeps a running one and reports the exit 3 refusal", () => {
  const ports = {
    ...replay("dk-status-stopped", "dk-start", "dk-status-running"),
    env,
  };
  assert.deepEqual(reconcileRunner(ports, root, ["ws"]), { pid: 178, action: "started" });
  assert.deepEqual(ports.calls, [
    ["status", "--root", root],
    ["start", "--root", root, "--notify", "ws"],
    ["status", "--root", root],
  ]);
  assert.deepEqual(reconcileRunner({ ...replay("dk-status-running"), env }, root, ["ws"]), {
    pid: 178,
    action: "kept",
  });
  // A runner that starts between status and start makes Delivery Kit refuse.
  assert.deepEqual(
    reconcileRunner({ ...replay("dk-status-stopped", "dk-start-again"), env }, root, ["ws"]),
    {
      action: "blocked",
      reason:
        "Delivery Kit refused to start: a root runner holds the root's locks " +
        "(delivery-kit: start: the root runner is already running; nothing started)",
    },
  );
  // Delivery Kit exits 1 and starts nothing while its root check reports a problem.
  assert.deepEqual(
    reconcileRunner({ ...replay("dk-status-stopped", "dk-start-check-problem"), env }, root, [
      "ws",
    ]),
    {
      action: "blocked",
      reason: `delivery-kit start failed: ${captured["dk-start-check-problem"]!.stderr.trim()}`,
    },
  );
});

test("stop accepts the Delivery Kit 18 signal and none receipts", () => {
  assert.deepEqual(stopManagedRunner({ ...replay("dk-stop-signal"), env }, root), {
    pid: 178,
    action: "stopped",
  });
  assert.deepEqual(stopManagedRunner({ ...replay("dk-stop-none"), env }, root), {
    action: "already-stopped",
  });
});
