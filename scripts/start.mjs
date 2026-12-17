#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  readRoleList,
  resolveAddresses,
  roleCheckBlock,
  workspaceLayout,
} from "./coordination-cli.mjs";
import { helpText, parseCommand } from "./command-line.mjs";
import { assertOrdinaryWorkspace } from "./retired-admission.mjs";
import {
  assertNotifyAddresses,
  currentRunnerPid,
  dkCommand,
  dkJson,
  runnerEnv,
  runnerStatus,
  startReceiptPid,
  workspaceDk,
} from "./delivery-runner.mjs";
import { observeRegisteredSessions } from "./session-observation.mjs";
import { resumeLock, runSessions } from "./sessions.mjs";
import { readWorkspaceSettings } from "./workspace-settings.mjs";
import {
  withWorkspaceLifecycle,
  workspaceWakeControl,
} from "./workspace-lifecycle.mjs";

const OPTION = "1. I am using this for local development";

export function sshAuthSock(uid = process.getuid()) {
  return `/run/user/${uid}/gcr/ssh`;
}

/** Parse `start [ADDRESS...] [options]` arguments, without the command name. */
export function parseStartArgs(argv) {
  const request = parseCommand(["start", ...argv]);
  return { ...request, roles: request.addresses };
}

export const usage = helpText("start");

export function selectRoles(roleList, requested) {
  if (!requested.length) return Object.keys(roleList.roles).sort();
  return resolveAddresses(roleList, requested);
}

// Preparing another harness than the registered one is held preparation only.
export function assertHarness(roleList, harness, roles, noBrief = false) {
  if (!harness || noBrief) return;
  const effective = (role) => roleList.roles[role].harness;
  const others = roles.filter((role) => effective(role) !== harness);
  if (others.length)
    throw new Error(
      `Registry harness differs from --harness ${harness} for ${others
        .map((role) => `${role} (${effective(role)})`)
        .join(
          ", ",
        )}. Use the registered harness, prepare the other one with --no-brief, or complete a handoff.`,
    );
}

export { runnerEnv };

export function runnerRunning(status) {
  return status.runner_lock_held === true || status.loop_lock_held === true;
}

export function verifyStarted(status, expectedPid) {
  const problems = [];
  if (status.running !== true) problems.push("runner is not running");
  if (status.runner_lock_held !== true)
    problems.push("runner lock is not held");
  if (status.loop_lock_held !== true) problems.push("loop lock is not held");
  if (status.identity_status !== "current")
    problems.push("runner identity is not current");
  if (status.identity?.pid !== expectedPid)
    problems.push("runner PID differs from the startup receipt");
  return problems;
}

// Classifies captured pane text; only the exact development channel dialog is confirmable.
export function classifyPane(text, channel) {
  const lines = text.split("\n").map((line) => line.trim());
  if (lines.some((line) => line.includes("Loading development channels"))) {
    const highlighted = lines.some((line) => line === `❯ ${OPTION}`);
    const channels = lines.filter((line) => line.startsWith("Channels:"));
    const exactChannel =
      channel &&
      channels.length === 1 &&
      channels[0] === `Channels: server:${channel}`;
    const pointers = lines.filter((line) => line.includes("❯")).length;
    const draft = lines.some((line) => /^[│|]?\s*>\s*\S/.test(line));
    return highlighted && exactChannel && pointers === 1 && !draft
      ? "channels"
      : "other-prompt";
  }
  if (/trust (?:this folder|the files)|Do you trust/i.test(text))
    return "trust";
  if (lines.some((line) => /^❯\s*\d+\.\s/.test(line))) return "other-prompt";
  return "none";
}

const PROMPT_REASONS = {
  trust: "Directory-trust prompt is waiting for the user",
  "other-prompt": "An unrecognized prompt is waiting for the user",
};

function promptStep(ports, item) {
  let text;
  try {
    text = ports.tmux(["capture-pane", "-p", "-t", item.pane]);
  } catch {
    return { ...item, done: true, blocked: "Launched pane is unavailable" };
  }
  const kind = classifyPane(text, item.channel);
  if (item.confirmed)
    return kind === "channels"
      ? item
      : { ...item, done: true, result: "channel prompt confirmed" };
  if (kind === "channels") {
    ports.tmux(["send-keys", "-t", item.pane, "Enter"]);
    return { ...item, confirmed: true };
  }
  if (PROMPT_REASONS[kind])
    return { ...item, done: true, blocked: PROMPT_REASONS[kind] };
  return item;
}

export async function confirmChannelPrompts(ports, timeoutMs, items) {
  const deadline = ports.now() + timeoutMs;
  let pending = items.map((item) => ({ ...item }));
  const finished = [];
  while (pending.length) {
    pending = pending.map((item) => promptStep(ports, item));
    finished.push(...pending.filter((item) => item.done));
    pending = pending.filter((item) => !item.done);
    if (!pending.length) break;
    if (ports.now() >= deadline) {
      for (const item of pending)
        finished.push({
          ...item,
          blocked: item.confirmed
            ? "Channel prompt still shown after confirmation"
            : "Channel prompt not observed before the timeout",
        });
      break;
    }
    await ports.sleep(1000);
  }
  return finished;
}

// Launch one role's session through the internal launch step of the session commands.
// Without --no-brief, Coordination Kit's role check must pass before the launch.
export async function launchRole(ports, root, options, revision, role) {
  if (!options.noBrief) {
    const block = roleCheckBlock(ports, root, role);
    if (block) return { role, state: "blocked", ...block };
  }
  const captured = [];
  try {
    await ports.sessions(
      {
        output: (text) => captured.push(text),
        ...(ports.ck ? { ck: ports.ck } : {}),
      },
      {
        command: "launch",
        addresses: [role],
        root,
        harness: options.harness,
        noBrief: options.noBrief,
        send: false,
        newConversation: options.newConversation,
        handoffMarker: options.handoffMarker,
      },
      revision,
    );
  } catch (error) {
    return { role, state: "blocked", reason: error.message };
  }
  const session = JSON.parse(captured.join("\n")).sessions[0];
  return {
    role,
    harness: session.harness,
    state: session.observedState ?? session.state,
    action: session.action,
    pane: session.pane,
  };
}

/** Keep a verified running runner, or start the workspace's runner and verify it. */
export function reconcileRunner(ports, root, notify) {
  const env = runnerEnv(ports.env, ports.socket);
  try {
    const status = runnerStatus(ports, root, env);
    if (runnerRunning(status)) {
      const pid = currentRunnerPid(status);
      if (pid === null)
        throw new Error(
          "Delivery Kit reports an incomplete runner identity or lock state",
        );
      return { pid, action: "kept" };
    }
    if (status.running !== false)
      throw new Error(
        "Delivery Kit status does not confirm both runner locks are free",
      );

    const pid = startReceiptPid(
      dkJson(ports, dkCommand.start(root, notify), env),
    );
    if (pid === null)
      throw new Error("Delivery Kit did not return an exact startup receipt");

    const problems = verifyStarted(runnerStatus(ports, root, env), pid);
    if (problems.length)
      throw new Error(
        `Started runner failed verification: ${problems.join("; ")}`,
      );
    return { pid, action: "started" };
  } catch (error) {
    return { action: "blocked", reason: error.message };
  }
}

/**
 * The JSON report of start and stop: {sessions, runner, wakes}. The runner is
 * null when the command left the workspace's Delivery Kit runner alone.
 */
export function formatReport(sessions, runner, wakes) {
  return JSON.stringify({ sessions, runner, wakes }, null, 2);
}

function mergePrompts(roles, prompts) {
  return roles.map((role) => {
    const prompt = prompts.find((item) => item.role === role.role);
    if (!prompt) return role;
    return prompt.blocked
      ? { ...role, state: "blocked", reason: prompt.blocked }
      : { ...role, prompt: prompt.result };
  });
}

function defaultPorts() {
  return {
    readFile: readFileSync,
    sessions: runSessions,
    tmux: (args) => {
      const result = spawnSync("tmux", args, { encoding: "utf8" });
      if (result.status !== 0) throw new Error(result.stderr.trim());
      return result.stdout;
    },
    sleep: (ms) => delay(ms),
    now: () => Date.now(),
    env: process.env,
    socket: sshAuthSock(),
    output: console.log,
  };
}

export async function main(
  overrides = {},
  argv = process.argv.slice(2),
  retiredOwner,
) {
  if (retiredOwner != null)
    throw new Error("The selected launcher owner interface has been retired");
  const ports = { ...defaultPorts(), ...overrides };
  const options = parseStartArgs(argv);
  if (options.help) {
    ports.output(usage);
    return 0;
  }
  const root = realpathSync(options.root ?? process.cwd());
  assertOrdinaryWorkspace(root);
  const roleList = readRoleList(ports, root);
  const layout = workspaceLayout(roleList);
  const wake = workspaceWakeControl(root, ports);
  return withWorkspaceLifecycle(layout, () =>
    startWorkspace(ports, root, layout, options, wake, roleList),
  );
}

async function startWorkspace(ports, root, layout, options, wake, roleList) {
  const wakesWerePaused = wake.paused?.(layout) === true;
  const {
    sessions: settings,
    deliveryStartup,
    deliverySshAgent,
    deliveryNotify,
  } = readWorkspaceSettings(root, ports.readFile);
  const roles = selectRoles(roleList, options.roles);
  assertHarness(roleList, options.harness, roles, options.noBrief);
  assertNotifyAddresses(roleList, deliveryNotify);
  // Only an unscoped start manages the runner. Held preparation starts sessions only.
  const manageRunner =
    deliveryStartup === "coordinator" &&
    !options.roles.length &&
    !options.noBrief;
  const roleResults = [];
  for (const role of roles) {
    const entry = roleList.roles[role];
    const harness = options.harness ?? entry.harness;
    // An unscoped start skips roles that Coordination Kit has not bound.
    if (!options.roles.length && entry.conversations[harness] === null)
      roleResults.push({ role, harness, state: "unbound", action: "none" });
    else
      roleResults.push(
        await launchRole(ports, root, options, roleList.revision, role),
      );
  }
  const launched = roleResults
    .filter(
      (r) =>
        settings.claudeChannel &&
        r.action === "launch-requested" &&
        r.harness === "claude" &&
        r.pane,
    )
    .map((item) => ({ ...item, channel: settings.claudeChannel }));
  const prompts = await confirmChannelPrompts(ports, 60000, launched);
  const runnerPorts = {
    dk: workspaceDk(root),
    ...ports,
    socket:
      deliverySshAgent === "desktop"
        ? ports.socket
        : deliverySshAgent === "inherit"
          ? ports.env.SSH_AUTH_SOCK
          : undefined,
  };
  if (manageRunner) assertOrdinaryWorkspace(root);
  const runner = manageRunner
    ? reconcileRunner(runnerPorts, root, deliveryNotify)
    : null;
  const report = mergePrompts(roleResults, prompts);
  const finish = (wakes, code) => {
    ports.output(formatReport(report, runner, wakes));
    return code;
  };
  const blocked =
    report.some((r) => r.state === "blocked") || runner?.action === "blocked";
  if (
    wakesWerePaused &&
    !options.roles.length &&
    !options.noBrief &&
    !blocked
  ) {
    try {
      await resumeLock(
        resolve(layout.stateDir, "session-resume.lock"),
        async () => {
          assertOrdinaryWorkspace(root);
          const current = readRoleList(ports, root);
          if (current.revision !== roleList.revision)
            throw new Error("Registry changed; retry start");
          const sessions = observeRegisteredSessions(current, settings, ports);
          if (
            sessions.some(
              (session) =>
                session.state !== "unbound" &&
                (session.state !== "live" ||
                  (!session.remoteRequested &&
                    (session.harness === "codex" || settings.remoteControl))),
            )
          )
            throw new Error(
              "Could not verify every registered session is live",
            );
          if (runner) {
            const env = runnerEnv(runnerPorts.env, runnerPorts.socket);
            const status = runnerStatus(runnerPorts, root, env);
            if (verifyStarted(status, runner.pid).length)
              throw new Error("Could not verify the Delivery Kit runner");
          }
          if (readRoleList(ports, root).revision !== roleList.revision)
            throw new Error("Registry changed; retry start");
          await wake.set(layout, false);
        },
      );
    } catch (error) {
      return finish({ paused: true, resumed: false, reason: error.message }, 1);
    }
    return finish({ paused: false, resumed: true }, blocked ? 1 : 0);
  }
  return finish({ paused: wakesWerePaused, resumed: false }, blocked ? 1 : 0);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
