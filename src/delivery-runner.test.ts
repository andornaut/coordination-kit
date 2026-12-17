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

// Real Delivery Kit 16.0.0 output for one throwaway root, captured from
// check, status, start and stop with the root path replaced by /workspace.
const captured = JSON.parse(
  readFileSync(new URL("testing/delivery-kit-16.json", import.meta.url), "utf8"),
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

test("check accepts the Delivery Kit 16 report and reports a runtime error (exit 1)", () => {
  assert.equal(deliveryCheck({ ...replay("dk-check"), env }, root).ok, true);
  assert.deepEqual(deliveryCheck({ ...replay("dk-check-runtime-error"), env }, root), {
    error: captured["dk-check-runtime-error"]!.stderr,
  });
  for (const result of [
    captured["dk-unknown"]!,
    { status: 1, stdout: captured["dk-check"]!.stdout },
    { status: 0, stdout: "" },
  ]) {
    assert.ok("error" in deliveryCheck({ dk: () => result, env }, root));
  }
});

test("status reads the Delivery Kit 16 runner with idle and notify and no drained", () => {
  assert.deepEqual(deliveryDiagnostics({ ...replay("dk-status-running"), env }, root), {
    runner: {
      status: "running",
      runnerLockHeld: true,
      loopLockHeld: true,
      idle: true,
      notify: ["ws"],
      identityStatus: "current",
      deliveryKitVersion: "16.0.0",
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

test("start starts a stopped runner, keeps a running one and reports the exit 3 refusal", () => {
  const ports = {
    ...replay("dk-status-stopped", "dk-start", "dk-status-running"),
    env,
    socket: undefined,
  };
  assert.deepEqual(reconcileRunner(ports, root, ["ws"]), { pid: 143, action: "started" });
  assert.deepEqual(ports.calls, [
    ["status", "--root", root],
    ["start", "--root", root, "--notify", "ws"],
    ["status", "--root", root],
  ]);
  assert.deepEqual(
    reconcileRunner({ ...replay("dk-status-running"), env, socket: undefined }, root, ["ws"]),
    { pid: 143, action: "kept" },
  );
  // A runner that starts between status and start makes Delivery Kit refuse.
  assert.deepEqual(
    reconcileRunner(
      { ...replay("dk-status-stopped", "dk-start-again"), env, socket: undefined },
      root,
      ["ws"],
    ),
    {
      action: "blocked",
      reason:
        "Delivery Kit refused to start: a root runner holds the root's locks " +
        "(delivery-kit: start: the root runner is already running; nothing started)",
    },
  );
  const failing = replay("dk-status-stopped");
  const failed = reconcileRunner(
    {
      dk: (args, dkEnv) =>
        args[0] === "start"
          ? { status: 1, stdout: "", stderr: "delivery-kit: start: deploy receipt invalid" }
          : failing.dk(args, dkEnv),
      env,
      socket: undefined,
    },
    root,
    ["ws"],
  );
  assert.deepEqual(failed, {
    action: "blocked",
    reason: "delivery-kit start failed: delivery-kit: start: deploy receipt invalid",
  });
});

test("stop accepts the Delivery Kit 16 signal and none receipts", () => {
  assert.deepEqual(stopManagedRunner({ ...replay("dk-stop-signal"), env }, root), {
    pid: 396,
    action: "stopped",
  });
  assert.deepEqual(stopManagedRunner({ ...replay("dk-stop-none"), env }, root), {
    action: "already-stopped",
  });
});
