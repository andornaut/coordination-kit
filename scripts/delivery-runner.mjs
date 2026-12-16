import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import { installedVersion } from "./role-tools.mjs";

export function runnerEnv(base, root, socket) {
  const env = {
    ...base,
    DELIVERY_KIT_ROOT: root,
  };
  delete env.SSH_AUTH_SOCK;
  if (socket !== undefined) env.SSH_AUTH_SOCK = socket;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  return env;
}

export function managedRunnerApps(apps, registry, deliveryStartup, roles) {
  return Object.keys(apps)
    .sort()
    .filter((app) => selectedLane(registry, deliveryStartup, roles, app));
}

function selectedLane(registry, deliveryStartup, roles, app) {
  return (
    deliveryStartup[app] === "coordinator" &&
    roles.includes(registry.operations?.[app]?.busOwner)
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

export function installedDk(layout, timeout = 300000) {
  const apps = layout.config.apps ?? layout.config.games;
  return (app, args, env) =>
    spawnSync(
      process.execPath,
      [
        resolve(
          layout.root,
          apps[app].path,
          "node_modules/@andornaut/delivery-kit/dist/cli.js",
        ),
        ...args,
      ],
      {
        env,
        encoding: "utf8",
        timeout,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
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
  return dkJson(ports, app, ["status", "--app", app], env);
}

// Delivery Kit allows 900 seconds to drain and 150 more for the locks to clear.
export const stopCommandTimeout = 1_080_000;

export function stopManagedRunner(ports, root, app) {
  const env = runnerEnv(ports.env, root, undefined);
  try {
    const receipt = dkJson(ports, app, ["runner", "stop", "--app", app], env);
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
        "Delivery Kit did not verify a drained stop. Check the lane status before retrying",
    };
  }
}

function adapterSelector(root) {
  try {
    const selector = JSON.parse(
      readFileSync(resolve(root, "delivery-adapter.json"), "utf8"),
    );
    if (
      selector?.schema !== 1 ||
      typeof selector.path !== "string" ||
      !selector.path ||
      isAbsolute(selector.path)
    )
      return { status: "unavailable" };
    return { status: "configured", path: selector.path };
  } catch (error) {
    return {
      status: error.code === "ENOENT" ? "not-configured" : "unavailable",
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
      status.appId !== app ||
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
        attested && typeof residentVersion === "string" ? residentVersion : null,
      ...(outcome ? { outcome } : {}),
    };
  } catch {
    return { status: "unavailable" };
  }
}

export function deliveryDiagnostics(
  layout,
  registry,
  deliveryStartup,
  roles,
  ports,
) {
  const { root, config } = layout;
  const apps = config.apps ?? config.games ?? {};
  const adapter = adapterSelector(root);
  const env = runnerEnv(process.env, root, process.env.SSH_AUTH_SOCK);
  const runnerPorts = { dk: ports.dk ?? installedDk(layout, 3000) };
  return {
    adapter,
    lanes: Object.keys(apps)
      .sort()
      .map((app) => {
        const installedDeliveryKit = installedVersion(
          resolve(root, apps[app].path),
          "@andornaut/delivery-kit",
        );
        const selectedForStartup = selectedLane(
          registry,
          deliveryStartup,
          roles,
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
