import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import { installedVersion } from "./role-tools.mjs";

// Delivery Kit and the Coordination Kit calls it makes both resolve the workspace from here.
export function runnerEnv(base, root, socket) {
  const env = {
    ...base,
    DELIVERY_KIT_ROOT: root,
    COORDINATION_KIT_ROOT: root,
  };
  delete env.SSH_AUTH_SOCK;
  if (socket !== undefined) env.SSH_AUTH_SOCK = socket;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  return env;
}

const DK_CLI = "node_modules/@andornaut/delivery-kit/dist/cli.js";

/** Run the Delivery Kit installed at the workspace root, or null when it has none. */
export function workspaceDk(root, timeout = 30000) {
  const cli = resolve(root, DK_CLI);
  if (!existsSync(cli)) return null;
  return (args, env) =>
    spawnSync(process.execPath, [cli, ...args], {
      env,
      encoding: "utf8",
      timeout,
      stdio: ["ignore", "pipe", "pipe"],
    });
}

/** Delivery Kit 15 command lines. Every Delivery Kit call takes its arguments from here. */
export const dkCommand = {
  list: () => ["status"],
  status: (app) => ["status", app],
  start: (app) => ["start", app],
  stop: (app) => ["stop", app],
  check: () => ["check"],
};

/**
 * The workspace's Delivery Kit apps as [{app, path}], from `delivery-kit status`
 * without an app: {"schema": 1, "apps": [STATUS]} sorted by appId, where each
 * per-app status also carries absolute `path` and `bus`. A workspace without Delivery Kit at its root
 * has no delivery apps.
 */
export function listDeliveryApps(ports, root) {
  const run =
    ports.workspaceDk === undefined ? workspaceDk(root) : ports.workspaceDk;
  if (!run) return [];
  const result = run(
    dkCommand.list(),
    runnerEnv(ports.env ?? process.env, root, undefined),
  );
  if (result.error || result.status !== 0)
    throw new Error(
      `delivery-kit status failed: ${
        result.stderr?.trim() ||
        result.error?.message ||
        `exit ${result.status}`
      }`,
    );
  let output;
  try {
    output = JSON.parse(result.stdout);
  } catch {
    throw new Error("delivery-kit status printed invalid JSON");
  }
  const valid =
    output?.schema === 1 &&
    Array.isArray(output.apps) &&
    output.apps.every(
      (entry) =>
        typeof entry?.appId === "string" &&
        entry.appId.length > 0 &&
        typeof entry.path === "string" &&
        isAbsolute(entry.path),
    ) &&
    new Set(output.apps.map((entry) => entry.appId)).size ===
      output.apps.length;
  if (!valid) throw new Error("Unexpected delivery-kit status output");
  return output.apps.map(({ appId, path }) => ({ app: appId, path }));
}

/**
 * Validate the Delivery Kit configuration with the workspace install's `check`.
 * Returns null without that install, otherwise {status: "passed"} or
 * {status: "failed", reason} from its exit status and stderr.
 */
export function deliveryCheck(ports, root) {
  const run =
    ports.workspaceDk === undefined ? workspaceDk(root) : ports.workspaceDk;
  if (!run) return null;
  const result = run(
    dkCommand.check(),
    runnerEnv(ports.env ?? process.env, root, undefined),
  );
  if (!result.error && result.status === 0) return { status: "passed" };
  return {
    status: "failed",
    reason:
      result.stderr?.trim() || result.error?.message || `exit ${result.status}`,
  };
}

// Without a selection, every delivery app with coordinator startup is selected.
// With one, only the selected apps.
export function managedRunnerApps(deliveryApps, deliveryStartup, selectedApps) {
  const apps = deliveryApps.map((deliveryApp) => deliveryApp.app);
  for (const app of Object.keys(deliveryStartup))
    if (!apps.includes(app))
      throw new Error(`Unknown app in deliveryStartup: ${app}`);
  return apps.filter((app) =>
    isSelectedForStartup(deliveryStartup, selectedApps, app),
  );
}

function isSelectedForStartup(deliveryStartup, selectedApps, app) {
  return (
    deliveryStartup[app] === "coordinator" &&
    (selectedApps === undefined || selectedApps.includes(app))
  );
}

export function isRunnerPid(pid) {
  return Number.isSafeInteger(pid) && pid > 0;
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

/** Run the Delivery Kit installed in an app's checkout. */
export function installedDk(deliveryApps, timeout = 300000) {
  const paths = Object.fromEntries(
    deliveryApps.map(({ app, path }) => [app, path]),
  );
  return (app, args, env) =>
    spawnSync(process.execPath, [resolve(paths[app], DK_CLI), ...args], {
      env,
      encoding: "utf8",
      timeout,
      stdio: ["ignore", "pipe", "pipe"],
    });
}

export function dkJson(ports, app, args, env) {
  const result = ports.dk(app, args, env);
  if (result.status !== 0)
    throw new Error(
      `delivery-kit ${args.slice(0, 2).join(" ")} failed: ${result.stderr.trim()}`,
    );
  return JSON.parse(result.stdout);
}

export function runnerStatus(ports, app, env) {
  const status = dkJson(ports, app, dkCommand.status(app), env);
  if (status?.appId !== app)
    throw new Error(`Delivery Kit status did not identify app ${app}`);
  return status;
}

// Delivery Kit allows 900 seconds to drain and 150 more for the locks to clear.
export const stopCommandTimeout = 1_080_000;

export function stopManagedRunner(ports, root, app) {
  const env = runnerEnv(ports.env, root, undefined);
  try {
    const receipt = dkJson(ports, app, dkCommand.stop(app), env);
    if (
      receipt.schema !== 1 ||
      receipt.appId !== app ||
      receipt.stopped !== true ||
      receipt.locksFree !== true
    )
      throw new Error("Delivery Kit did not verify that both locks are free");
    if (receipt.method === "none" && receipt.pid === null)
      return { app, action: "already-stopped" };
    if (receipt.method === "signal" && isRunnerPid(receipt.pid))
      return { app, pid: receipt.pid, action: "stopped" };
    throw new Error("Delivery Kit did not return an exact stop receipt");
  } catch {
    return {
      app,
      action: "blocked",
      reason:
        "Delivery Kit did not verify a drained stop. Check the app's delivery status before retrying",
    };
  }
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

function observeRunner(ports, app, env) {
  try {
    const status = runnerStatus(ports, app, env);
    if (
      !["running", "not running"].includes(status.status) ||
      typeof status.runner_lock_held !== "boolean" ||
      typeof status.loop_lock_held !== "boolean"
    )
      return { status: "unavailable" };
    const attested =
      status.status === "running" &&
      status.runner_lock_held &&
      status.loop_lock_held &&
      status.identity_status === "current" &&
      status.provenance?.resident_status === "attested";
    const residentVersion = status.provenance?.resident?.version;
    const outcome = deliveryOutcome(status.delivery);
    return {
      status: status.status,
      runnerLockHeld: status.runner_lock_held,
      loopLockHeld: status.loop_lock_held,
      idle: typeof status.idle === "boolean" ? status.idle : null,
      drained: typeof status.drained === "boolean" ? status.drained : null,
      identityStatus: [
        "current",
        "stale",
        "unattested",
        "unreadable",
        "absent",
      ].includes(status.identity_status)
        ? status.identity_status
        : "unknown",
      deliveryKitVersion:
        attested && typeof residentVersion === "string"
          ? residentVersion
          : null,
      ...(outcome ? { outcome } : {}),
    };
  } catch {
    return { status: "unavailable" };
  }
}

export function deliveryDiagnostics(
  root,
  deliveryApps,
  deliveryStartup,
  selectedApps,
  ports,
) {
  const env = runnerEnv(process.env, root, process.env.SSH_AUTH_SOCK);
  const runnerPorts = { dk: ports.dk ?? installedDk(deliveryApps, 3000) };
  return {
    apps: deliveryApps.map(({ app, path }) => {
      const installedDeliveryKit = installedVersion(
        path,
        "@andornaut/delivery-kit",
      );
      const selectedForStartup = isSelectedForStartup(
        deliveryStartup,
        selectedApps,
        app,
      );
      let runner = { status: "not-observed" };
      if (selectedForStartup)
        runner = installedDeliveryKit
          ? observeRunner(runnerPorts, app, env)
          : { status: "unavailable" };
      return {
        app,
        startup: deliveryStartup[app] ?? "unconfigured",
        selectedForStartup,
        installedDeliveryKit,
        runner,
      };
    }),
  };
}
