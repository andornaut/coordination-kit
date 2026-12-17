import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

import { installedVersion } from "./role-tools.mjs";

// Delivery Kit takes its paths as arguments, so the environment only carries
// the SSH agent choice and never the caller's native session identity.
export function runnerEnv(base, socket) {
  const env = { ...base };
  delete env.SSH_AUTH_SOCK;
  if (socket !== undefined) env.SSH_AUTH_SOCK = socket;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  return env;
}

const DK_CLI = "node_modules/@andornaut/delivery-kit/dist/cli.js";

/**
 * The delivery apps: each key of the deliveryStartup setting, resolved against
 * the role list's apps. Returns [{app, path, root, notify, startup}] sorted by
 * app, with absolute paths. Delivery Kit owns each app's state, in the app's
 * `.delivery-kit/bus`. An unknown app, an app without a path or an unknown
 * deliveryNotify address is an error.
 */
export function deliveryApps(roleList, settings) {
  const { deliveryStartup = {}, deliveryNotify = [] } = settings;
  for (const address of deliveryNotify)
    if (
      !Object.hasOwn(roleList.roles, address) &&
      !Object.hasOwn(roleList.apps, address)
    )
      throw new Error(`Unknown address in deliveryNotify: ${address}`);
  return Object.keys(deliveryStartup)
    .sort()
    .map((app) => {
      if (!Object.hasOwn(roleList.apps, app))
        throw new Error(`Unknown app in deliveryStartup: ${app}`);
      const { path } = roleList.apps[app];
      if (path === null)
        throw new Error(
          `deliveryStartup app ${app} has no path in coordination-kit role list`,
        );
      return {
        app,
        path,
        root: roleList.root,
        notify: deliveryNotify,
        startup: deliveryStartup[app],
      };
    });
}

/** Delivery Kit 15 command lines for one delivery app. Every Delivery Kit call takes its arguments from here. */
export const dkCommand = {
  check: (target) => ["check", "--repo", target.path],
  status: (target) => ["status", "--repo", target.path],
  start: (target) => [
    "start",
    "--repo",
    target.path,
    "--coordination-root",
    target.root,
    ...target.notify.flatMap((address) => ["--notify", address]),
  ],
  stop: (target) => ["stop", "--repo", target.path],
};

/**
 * Run `delivery-kit check` for each delivery app. Returns [{appId, ok, problems}],
 * or {app, error} when the call fails, exits 2 or prints unexpected output.
 */
export function deliveryCheck(ports, targets) {
  const dk = ports.dk ?? installedDk(targets, 30000);
  const env = runnerEnv(ports.env ?? process.env, undefined);
  return targets.map((target) => {
    const result = dk(target.app, dkCommand.check(target), env);
    if (!result.error && [0, 1].includes(result.status)) {
      try {
        const output = JSON.parse(result.stdout);
        if (
          output?.appId === target.app &&
          typeof output.ok === "boolean" &&
          Array.isArray(output.problems)
        )
          return {
            appId: output.appId,
            ok: output.ok,
            problems: output.problems,
          };
      } catch {
        // Unparseable output is reported as an error below.
      }
    }
    return {
      app: target.app,
      error:
        result.stderr?.trim() ||
        result.error?.message ||
        `unexpected delivery-kit check output (exit ${result.status})`,
    };
  });
}

// Without a selection, every delivery app with coordinator startup is selected.
// With one, only the selected apps.
export function managedRunners(targets, selectedApps) {
  return targets.filter((target) => isSelectedForStartup(target, selectedApps));
}

function isSelectedForStartup(target, selectedApps) {
  return (
    target.startup === "coordinator" &&
    (selectedApps === undefined || selectedApps.includes(target.app))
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

/** Run the Delivery Kit installed in each delivery app's checkout. */
export function installedDk(targets, timeout = 300000) {
  const paths = Object.fromEntries(targets.map(({ app, path }) => [app, path]));
  return (app, args, env) =>
    spawnSync(process.execPath, [resolve(paths[app], DK_CLI), ...args], {
      env,
      encoding: "utf8",
      timeout,
      stdio: ["ignore", "pipe", "pipe"],
    });
}

export function dkJson(ports, target, args, env) {
  const result = ports.dk(target.app, args, env);
  if (result.status !== 0)
    throw new Error(
      `delivery-kit ${args[0]} failed for ${target.app}: ${result.stderr.trim()}`,
    );
  return JSON.parse(result.stdout);
}

export function runnerStatus(ports, target, env) {
  const status = dkJson(ports, target, dkCommand.status(target), env);
  if (status?.appId !== target.app)
    throw new Error(`Delivery Kit status did not identify app ${target.app}`);
  return status;
}

// Delivery Kit allows 900 seconds to drain and 150 more for the locks to clear.
export const stopCommandTimeout = 1_080_000;

export function stopManagedRunner(ports, target) {
  const { app } = target;
  const env = runnerEnv(ports.env, undefined);
  try {
    const receipt = dkJson(ports, target, dkCommand.stop(target), env);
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

function observeRunner(ports, target, env) {
  try {
    const status = runnerStatus(ports, target, env);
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

export function deliveryDiagnostics(targets, selectedApps, ports) {
  const env = runnerEnv(process.env, process.env.SSH_AUTH_SOCK);
  const runnerPorts = { dk: ports.dk ?? installedDk(targets, 3000) };
  return {
    apps: targets.map((target) => {
      const installedDeliveryKit = installedVersion(
        target.path,
        "@andornaut/delivery-kit",
      );
      const selectedForStartup = isSelectedForStartup(target, selectedApps);
      let runner = { status: "not-observed" };
      if (selectedForStartup)
        runner = installedDeliveryKit
          ? observeRunner(runnerPorts, target, env)
          : { status: "unavailable" };
      return {
        app: target.app,
        startup: target.startup,
        selectedForStartup,
        installedDeliveryKit,
        runner,
      };
    }),
  };
}
