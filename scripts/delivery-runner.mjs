import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

// Delivery Kit takes the workspace root as an argument, so the environment only
// carries the SSH agent choice and never the caller's native session identity.
export function runnerEnv(base, socket) {
  const env = { ...base };
  delete env.SSH_AUTH_SOCK;
  if (socket !== undefined) env.SSH_AUTH_SOCK = socket;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  return env;
}

const DK_CLI = "node_modules/@andornaut/delivery-kit/dist/cli.js";

/** Fail on a deliveryNotify entry that is neither a role address nor an app. */
export function assertNotifyAddresses(roleList, notify) {
  for (const address of notify)
    if (
      !Object.hasOwn(roleList.roles, address) &&
      !Object.hasOwn(roleList.apps, address)
    )
      throw new Error(`Unknown address in deliveryNotify: ${address}`);
}

// Delivery Kit takes the workspace root the same way Coordination Kit does.
const rootFlag = "--root";

/**
 * Delivery Kit 15 command lines for the workspace's one runner. Every Delivery
 * Kit call takes its arguments from here.
 */
export const dkCommand = {
  check: (root) => ["check", rootFlag, root],
  status: (root) => ["status", rootFlag, root],
  start: (root, notify) => [
    "start",
    rootFlag,
    root,
    ...notify.flatMap((address) => ["--notify", address]),
  ],
  stop: (root) => ["stop", rootFlag, root],
};

/**
 * Run `delivery-kit check --root ROOT` once. Returns its JSON output, or
 * {error} when the call fails, exits 2 or prints unexpected output.
 */
export function deliveryCheck(ports, root) {
  const dk = ports.dk ?? workspaceDk(root, 30000);
  const env = runnerEnv(ports.env ?? process.env, undefined);
  let result;
  try {
    result = dk(dkCommand.check(root), env);
  } catch (error) {
    return { error: error.message };
  }
  if (!result.error && [0, 1].includes(result.status)) {
    try {
      const output = JSON.parse(result.stdout);
      if (
        typeof output?.ok === "boolean" &&
        output.ok === (result.status === 0)
      )
        return output;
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

export function isRunnerPid(pid) {
  return Number.isSafeInteger(pid) && pid > 0;
}

// CLEANUP (added 2026-12-17): the root runner fields below are pending
// qualification against the Delivery Kit 15 release SHA. Remove this note once
// they are confirmed.
/**
 * The root runner from `status --root`, and the start and stop receipts. They
 * keep the Delivery Kit 14 lock and identity fields: `running`,
 * `runner_lock_held`, `loop_lock_held`, `identity_status` and `identity.pid`.
 */
export function rootRunner(status) {
  const runner = status?.runner;
  if (
    runner === null ||
    typeof runner !== "object" ||
    typeof runner.running !== "boolean" ||
    typeof runner.runner_lock_held !== "boolean" ||
    typeof runner.loop_lock_held !== "boolean"
  )
    throw new Error("Delivery Kit status did not describe the runner");
  return runner;
}

export function startReceiptPid(receipt) {
  return receipt?.schema === 1 &&
    receipt.started === true &&
    receipt.method === "spawn" &&
    isRunnerPid(receipt.pid)
    ? receipt.pid
    : null;
}

function stopReceiptResult(receipt) {
  if (
    receipt?.schema !== 1 ||
    receipt.stopped !== true ||
    receipt.locksFree !== true
  )
    return null;
  if (receipt.method === "none" && receipt.pid === null)
    return { action: "already-stopped" };
  if (receipt.method === "signal" && isRunnerPid(receipt.pid))
    return { pid: receipt.pid, action: "stopped" };
  return null;
}

export function currentRunnerPid(status) {
  const pid = status.identity?.pid;
  return status.identity_status === "current" &&
    status.runner_lock_held === true &&
    status.loop_lock_held === true &&
    isRunnerPid(pid)
    ? pid
    : null;
}

/**
 * Run the Delivery Kit installed at the workspace root. A missing install fails
 * each call.
 */
export function workspaceDk(root, timeout = 300000) {
  const cli = resolve(root, DK_CLI);
  return (args, env) => {
    if (!existsSync(cli))
      throw new Error(`Workspace Delivery Kit CLI missing: ${cli}`);
    return spawnSync(process.execPath, [cli, ...args], {
      env,
      encoding: "utf8",
      timeout,
      stdio: ["ignore", "pipe", "pipe"],
    });
  };
}

export function dkJson(ports, args, env) {
  const result = ports.dk(args, env);
  if (result.status !== 0)
    throw new Error(`delivery-kit ${args[0]} failed: ${result.stderr.trim()}`);
  return JSON.parse(result.stdout);
}

/** The root runner's status fields. */
export function runnerStatus(ports, root, env) {
  return rootRunner(dkJson(ports, dkCommand.status(root), env));
}

// Delivery Kit allows 900 seconds to drain and 150 more for the locks to clear.
export const stopCommandTimeout = 1_080_000;

export function stopManagedRunner(ports, root) {
  const env = runnerEnv(ports.env, undefined);
  try {
    const result = stopReceiptResult(dkJson(ports, dkCommand.stop(root), env));
    if (result) return result;
  } catch {
    // Every failure is reported as the same blocked stop.
  }
  return {
    action: "blocked",
    reason:
      "Delivery Kit did not verify a drained stop. Check delivery-kit status before retrying",
  };
}

const deliverySha = (value) =>
  typeof value === "string" && /^[a-f0-9]{40}$/.test(value) ? value : null;

function deliveryOutcome(delivery) {
  const pushSha = deliverySha(delivery?.push_sha);
  const lastDeployedSha = deliverySha(delivery?.last_deployed_sha);
  if (pushSha === null && lastDeployedSha === null) return null;
  return {
    pushSha,
    ci:
      pushSha !== null &&
      [
        "failure",
        "pending",
        "running",
        "success",
        "timeout",
        "unauthenticated",
      ].includes(delivery.ci)
        ? delivery.ci
        : null,
    deployment:
      pushSha !== null &&
      ["disabled", "failure", "pending", "skipped", "success"].includes(
        delivery.deployment,
      )
        ? delivery.deployment
        : null,
    lastDeployedSha,
  };
}

const identityStatuses = [
  "current",
  "stale",
  "unattested",
  "unreadable",
  "absent",
];

function observeRunner(runner) {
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
    deliveryKitVersion:
      attested && typeof residentVersion === "string" ? residentVersion : null,
  };
}

/**
 * Observe the workspace runner and each delivery app's last outcome with one
 * `status --root ROOT`. Returns {runner, apps}; the runner is
 * {status: "unavailable"} when the call or its output fails.
 */
export function deliveryDiagnostics(ports, root) {
  const env = runnerEnv(process.env, process.env.SSH_AUTH_SOCK);
  try {
    const status = dkJson(
      { dk: ports.dk ?? workspaceDk(root, 3000) },
      dkCommand.status(root),
      env,
    );
    const runner = observeRunner(rootRunner(status));
    const apps = Array.isArray(status.apps) ? status.apps : [];
    return {
      runner,
      apps: apps
        .filter((entry) => typeof entry?.appId === "string")
        .map((entry) => {
          const outcome = deliveryOutcome(entry.delivery);
          return { app: entry.appId, ...(outcome ? { outcome } : {}) };
        }),
    };
  } catch {
    return { runner: { status: "unavailable" }, apps: [] };
  }
}
