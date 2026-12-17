import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { errorMessage, isObject } from "./coordination-cli.ts";
import type { DkPort, Env, Json, Ports, ProcessResult, RoleList } from "./types.ts";

// Delivery Kit takes the workspace root as an argument, so the environment only
// carries the SSH agent choice and never the caller's native session identity.
export function runnerEnv(base: Env, socket: string | undefined): Env {
  const env = { ...base };
  delete env.SSH_AUTH_SOCK;
  if (socket !== undefined) {
    env.SSH_AUTH_SOCK = socket;
  }
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  return env;
}

const DK_CLI = "node_modules/@andornaut/delivery-kit/dist/cli.js";

/** Fail on a deliveryNotify entry that is neither a role address nor an app. */
export function assertNotifyAddresses(roleList: RoleList, notify: string[]): void {
  for (const address of notify) {
    if (!Object.hasOwn(roleList.roles, address) && !Object.hasOwn(roleList.apps, address)) {
      throw new Error(`Unknown address in deliveryNotify: ${address}`);
    }
  }
}

// Delivery Kit takes the workspace root the same way Coordination Kit does.
const rootFlag = "--root";

/**
 * Delivery Kit 15 command lines for the workspace's one runner. Every Delivery
 * Kit call takes its arguments from here.
 */
export const dkCommand = {
  check: (root: string) => ["check", rootFlag, root],
  start: (root: string, notify: string[]) => [
    "start",
    rootFlag,
    root,
    ...notify.flatMap((address) => ["--notify", address]),
  ],
  status: (root: string) => ["status", rootFlag, root],
  stop: (root: string) => ["stop", rootFlag, root],
};

/**
 * Run `delivery-kit check --root ROOT` once. Returns its JSON output, or
 * {error} when the call fails, exits 2 or prints unexpected output.
 */
export function deliveryCheck(ports: Ports, root: string): Json {
  const dk = ports.dk ?? workspaceDk(root, 30000);
  const env = runnerEnv(ports.env ?? process.env, undefined);
  let result: ProcessResult;
  try {
    result = dk(dkCommand.check(root), env);
  } catch (error) {
    return { error: errorMessage(error) };
  }
  if (!result.error && (result.status === 0 || result.status === 1)) {
    try {
      const output: unknown = JSON.parse(result.stdout ?? "");
      if (
        isObject(output) &&
        typeof output.ok === "boolean" &&
        output.ok === (result.status === 0)
      ) {
        return output;
      }
    } catch {
      // Unparseable output is reported as an error below.
    }
  }
  return {
    error:
      result.stderr?.trim() ||
      result.error?.message ||
      `unexpected delivery-kit check output (exit ${result.status})`,
  };
}

export function isRunnerPid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0;
}

/** The root runner fields Workspace Kit reads from Delivery Kit status. */
export interface RunnerStatus {
  running: boolean;
  runner_lock_held: boolean;
  loop_lock_held: boolean;
  identity_status?: unknown;
  identity?: { pid?: unknown } | null;
  idle?: unknown;
  drained?: unknown;
  provenance?: { resident_status?: unknown; resident?: { version?: unknown } } | null;
}

// CLEANUP (added 2026-12-17): the root runner fields below are pending
// qualification against the Delivery Kit 15 release SHA. Remove this note once
// they are confirmed.
/**
 * The root runner from `status --root`, and the start and stop receipts. They
 * keep the Delivery Kit 14 lock and identity fields: `running`,
 * `runner_lock_held`, `loop_lock_held`, `identity_status` and `identity.pid`.
 */
export function rootRunner(status: unknown): RunnerStatus {
  const runner = isObject(status) ? status.runner : undefined;
  if (
    !isObject(runner) ||
    typeof runner.running !== "boolean" ||
    typeof runner.runner_lock_held !== "boolean" ||
    typeof runner.loop_lock_held !== "boolean"
  ) {
    throw new Error("Delivery Kit status did not describe the runner");
  }
  return runner as unknown as RunnerStatus;
}

export function startReceiptPid(receipt: unknown): number | null {
  return isObject(receipt) &&
    receipt.schema === 1 &&
    receipt.started === true &&
    receipt.method === "spawn" &&
    isRunnerPid(receipt.pid)
    ? receipt.pid
    : null;
}

export interface RunnerResult {
  action: string;
  pid?: number;
  reason?: string;
}

function stopReceiptResult(receipt: unknown): RunnerResult | null {
  if (
    !isObject(receipt) ||
    receipt.schema !== 1 ||
    receipt.stopped !== true ||
    receipt.locksFree !== true
  ) {
    return null;
  }
  if (receipt.method === "none" && receipt.pid === null) {
    return { action: "already-stopped" };
  }
  if (receipt.method === "signal" && isRunnerPid(receipt.pid)) {
    return { pid: receipt.pid, action: "stopped" };
  }
  return null;
}

export function currentRunnerPid(status: RunnerStatus): number | null {
  const pid = status.identity?.pid;
  return status.identity_status === "current" &&
    status.runner_lock_held &&
    status.loop_lock_held &&
    isRunnerPid(pid)
    ? pid
    : null;
}

/**
 * Run the Delivery Kit installed at the workspace root. A missing install fails
 * each call.
 */
export function workspaceDk(root: string, timeout = 300000): DkPort {
  const cli = resolve(root, DK_CLI);
  return (args, env) => {
    if (!existsSync(cli)) {
      throw new Error(`Workspace Delivery Kit CLI missing: ${cli}`);
    }
    return spawnSync(process.execPath, [cli, ...args], {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout,
    });
  };
}

export function dkJson(ports: { dk: DkPort }, args: string[], env: Env): unknown {
  const result = ports.dk(args, env);
  if (result.status !== 0) {
    throw new Error(`delivery-kit ${args[0]} failed: ${result.stderr?.trim()}`);
  }
  return JSON.parse(result.stdout ?? "");
}

/** The root runner's status fields. */
export function runnerStatus(ports: { dk: DkPort }, root: string, env: Env): RunnerStatus {
  return rootRunner(dkJson(ports, dkCommand.status(root), env));
}

// Delivery Kit allows 900 seconds to drain and 150 more for the locks to clear.
export const stopCommandTimeout = 1_080_000;

export function stopManagedRunner(ports: { dk: DkPort; env: Env }, root: string): RunnerResult {
  const env = runnerEnv(ports.env, undefined);
  try {
    const result = stopReceiptResult(dkJson(ports, dkCommand.stop(root), env));
    if (result) {
      return result;
    }
  } catch {
    // Every failure is reported as the same blocked stop.
  }
  return {
    action: "blocked",
    reason: "Delivery Kit did not verify a drained stop. Check delivery-kit status before retrying",
  };
}

const deliverySha = (value: unknown): string | null =>
  typeof value === "string" && /^[a-f0-9]{40}$/.test(value) ? value : null;

const ciStates: readonly unknown[] = [
  "failure",
  "pending",
  "running",
  "success",
  "timeout",
  "unauthenticated",
];
const deploymentStates: readonly unknown[] = [
  "disabled",
  "failure",
  "pending",
  "skipped",
  "success",
];

function deliveryOutcome(delivery: unknown) {
  const fields = isObject(delivery) ? delivery : {};
  const pushSha = deliverySha(fields.push_sha);
  const lastDeployedSha = deliverySha(fields.last_deployed_sha);
  if (pushSha === null && lastDeployedSha === null) {
    return null;
  }
  return {
    pushSha,
    ci: pushSha !== null && ciStates.includes(fields.ci) ? fields.ci : null,
    deployment:
      pushSha !== null && deploymentStates.includes(fields.deployment) ? fields.deployment : null,
    lastDeployedSha,
  };
}

const identityStatuses: readonly unknown[] = [
  "current",
  "stale",
  "unattested",
  "unreadable",
  "absent",
];

function observeRunner(runner: RunnerStatus) {
  const attested =
    runner.running &&
    runner.runner_lock_held &&
    runner.loop_lock_held &&
    runner.identity_status === "current" &&
    runner.provenance?.resident_status === "attested";
  const residentVersion = runner.provenance?.resident?.version;
  return {
    status: runner.running ? "running" : "not running",
    runnerLockHeld: runner.runner_lock_held,
    loopLockHeld: runner.loop_lock_held,
    idle: typeof runner.idle === "boolean" ? runner.idle : null,
    drained: typeof runner.drained === "boolean" ? runner.drained : null,
    identityStatus: identityStatuses.includes(runner.identity_status)
      ? runner.identity_status
      : "unknown",
    deliveryKitVersion: attested && typeof residentVersion === "string" ? residentVersion : null,
  };
}

/**
 * Observe the workspace runner and each delivery app's last outcome with one
 * `status --root ROOT`. Returns {runner, apps}; the runner is
 * {status: "unavailable"} when the call or its output fails.
 */
export function deliveryDiagnostics(ports: Ports, root: string): { runner: Json; apps: Json[] } {
  const env = runnerEnv(process.env, process.env.SSH_AUTH_SOCK);
  try {
    const status = dkJson({ dk: ports.dk ?? workspaceDk(root, 3000) }, dkCommand.status(root), env);
    const runner = observeRunner(rootRunner(status));
    const apps: unknown[] =
      isObject(status) && Array.isArray(status.apps) ? (status.apps as unknown[]) : [];
    return {
      runner,
      apps: apps
        .filter((entry) => isObject(entry) && typeof entry.appId === "string")
        .map((entry) => {
          const { appId, delivery } = entry as Json;
          const outcome = deliveryOutcome(delivery);
          return { app: appId, ...(outcome ? { outcome } : {}) };
        }),
    };
  } catch {
    return { runner: { status: "unavailable" }, apps: [] };
  }
}
