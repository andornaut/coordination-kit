import { errorMessage, isObject, operatorEnv, processFailure, runKit } from "./coordination-cli.ts";
import { deliveryCli, installedCli } from "./installed-kits.ts";
import { type Problem, problem } from "./problems.ts";
import type { DkPort, Env, Json, Ports, ProcessResult, RoleList } from "./types.ts";

// Delivery Kit takes the workspace root as an argument, so the environment carries no kit root,
// no SSH agent and never the caller's native session identity. Pushes use the repository's SSH
// configuration.
export function runnerEnv(base: Env): Env {
  const env = operatorEnv(base);
  delete env.DELIVERY_KIT_ROOT;
  delete env.COORDINATION_KIT_ROOT;
  delete env.SSH_AUTH_SOCK;
  return env;
}

/** A problem for each delivery.notify entry that is neither a role address nor an app. */
export function notifyProblems(roleList: RoleList, notify: string[]): Problem[] {
  return notify
    .filter(
      (address) =>
        !Object.hasOwn(roleList.roles, address) && !Object.hasOwn(roleList.apps, address),
    )
    .map((address) =>
      problem("notify-address-unknown", `Unknown address in delivery.notify: ${address}`, address),
    );
}

/** Fail on a delivery.notify entry that is neither a role address nor an app. */
export function assertNotifyAddresses(roleList: RoleList, notify: string[]): void {
  const [first] = notifyProblems(roleList, notify);
  if (first) {
    throw new Error(first.message);
  }
}

// Delivery Kit takes the workspace root the same way Coordination Kit does.
const rootFlag = "--root";

/**
 * Delivery Kit 18 command lines for the workspace's one runner. Every Delivery
 * Kit call takes its arguments from here. `start` passes the complete notify
 * set; without addresses the runner has no other recipients.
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
 * Run `delivery-kit check --root ROOT` once. Returns its JSON report, or
 * {error} when the call fails, exits other than 0 or 1, or prints no report
 * whose `ok` matches the exit. Delivery Kit 18 also exits 1 on a runtime error,
 * with no report on stdout.
 */
export function deliveryCheck(ports: Ports, root: string): Json {
  const dk = ports.dk ?? workspaceDk(root, 30000);
  const env = runnerEnv(ports.env ?? process.env);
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
    error: processFailure(result, `unexpected delivery-kit check output (exit ${result.status})`),
  };
}

export function isRunnerPid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0;
}

/** The root runner fields Workspace Kit reads from Delivery Kit status. */
export interface RunnerStatus {
  /** Derived from the root runner's `status`, "running" or "not running". */
  running: boolean;
  runner_lock_held: boolean;
  loop_lock_held: boolean;
  identity_status?: unknown;
  identity?: { pid?: unknown } | null;
  idle?: unknown;
  notify?: unknown;
  provenance?: { resident_status?: unknown; resident?: { version?: unknown } } | null;
}

/**
 * The root runner from Delivery Kit 18 `status --root`: its `status`
 * ("running" or "not running"), `runner_lock_held`, `loop_lock_held`,
 * `identity_status`, `identity.pid`, `idle` and `notify`.
 */
export function rootRunner(status: unknown): RunnerStatus {
  const runner = isObject(status) ? status.runner : undefined;
  if (
    !isObject(runner) ||
    (runner.status !== "running" && runner.status !== "not running") ||
    typeof runner.runner_lock_held !== "boolean" ||
    typeof runner.loop_lock_held !== "boolean"
  ) {
    throw new Error("Delivery Kit status did not describe the runner");
  }
  return { ...runner, running: runner.status === "running" } as unknown as RunnerStatus;
}

function startReceiptPid(receipt: unknown): number | null {
  return isObject(receipt) &&
    receipt.schema === 1 &&
    receipt.started === true &&
    receipt.method === "spawn" &&
    isRunnerPid(receipt.pid)
    ? receipt.pid
    : null;
}

// Delivery Kit exits 3 when `start` finds a root runner holding the root's locks.
const startRefused = 3;

/**
 * Run `delivery-kit start` and return the PID of its exact startup receipt.
 * Throws when Delivery Kit refuses (a runner holds the locks), fails or prints
 * no receipt.
 */
export function startRunner(
  ports: { dk: DkPort },
  root: string,
  notify: string[],
  env: Env,
): number {
  const args = dkCommand.start(root, notify);
  const result = ports.dk(args, env);
  if (!result.error && result.status === startRefused) {
    const detail = processFailure(result);
    throw new Error(
      `Delivery Kit refused to start: a root runner holds the root's locks (${detail})`,
    );
  }
  const pid = startReceiptPid(parseDkResult(args, result));
  if (pid === null) {
    throw new Error("Delivery Kit did not return an exact startup receipt");
  }
  return pid;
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
  return (args, env) => runKit(installedCli(root, deliveryCli), args, env, timeout);
}

function parseDkResult(args: string[], result: ProcessResult): unknown {
  if (result.error || result.status !== 0) {
    throw new Error(`delivery-kit ${args[0]} failed: ${processFailure(result)}`);
  }
  try {
    return JSON.parse(result.stdout ?? "");
  } catch {
    throw new Error(`delivery-kit ${args[0]} printed invalid JSON`);
  }
}

/** Run one Delivery Kit command and parse its JSON stdout; throw unless it exits 0. */
export function dkJson(ports: { dk: DkPort }, args: string[], env: Env): unknown {
  return parseDkResult(args, ports.dk(args, env));
}

/** The root runner's status fields. */
export function runnerStatus(ports: { dk: DkPort }, root: string, env: Env): RunnerStatus {
  return rootRunner(dkJson(ports, dkCommand.status(root), env));
}

// Delivery Kit waits 900 seconds for every app to be idle and 150 more for the locks to clear.
export const stopCommandTimeout = 1_080_000;

export function stopManagedRunner(ports: { dk: DkPort; env: Env }, root: string): RunnerResult {
  const env = runnerEnv(ports.env);
  let cause = "it returned no stop receipt with the locks free";
  try {
    const result = stopReceiptResult(dkJson(ports, dkCommand.stop(root), env));
    if (result) {
      return result;
    }
  } catch (error) {
    cause = errorMessage(error);
  }
  return {
    action: "blocked",
    reason:
      `Delivery Kit did not verify an idle stop (${cause}). ` +
      "Check delivery-kit status before retrying",
  };
}

const deliverySha = (value: unknown): string | null =>
  typeof value === "string" && /^[a-f0-9]{40}$/.test(value) ? value : null;

const ciStates: readonly unknown[] = [
  "failure",
  "pending",
  "running",
  "success",
  "superseded",
  "timeout",
  "unauthenticated",
];
const deploymentStates: readonly unknown[] = [
  "disabled",
  "failure",
  "pending",
  "skipped",
  "success",
  "superseded",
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
    notify:
      Array.isArray(runner.notify) && runner.notify.every((address) => typeof address === "string")
        ? (runner.notify as string[])
        : null,
    identityStatus: identityStatuses.includes(runner.identity_status)
      ? runner.identity_status
      : "unknown",
    deliveryKitVersion: attested && typeof residentVersion === "string" ? residentVersion : null,
  };
}

/**
 * Observe the workspace runner and each delivery app's last outcome with one
 * `status --root ROOT`. Returns {runner, apps}; the runner is
 * {status: "unavailable", reason} when the call or its output fails.
 */
export function deliveryDiagnostics(ports: Ports, root: string): { runner: Json; apps: Json[] } {
  const env = runnerEnv(ports.env ?? process.env);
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
  } catch (error) {
    return { runner: { status: "unavailable", reason: errorMessage(error) }, apps: [] };
  }
}
