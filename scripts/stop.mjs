import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  pendingQuestionRoles,
  readRoleList,
  workspaceLayout,
} from "./coordination-cli.mjs";
import {
  listDeliveryApps,
  installedDk,
  managedRunnerApps,
  stopCommandTimeout,
  stopManagedRunner,
} from "./delivery-runner.mjs";
import { helpText, parseCommand } from "./command-line.mjs";
import { assertOrdinaryWorkspace } from "./retired-admission.mjs";
import { observeRegisteredSessions, runTmux } from "./session-observation.mjs";
import { resumeLock } from "./sessions.mjs";
import { classifyPane, formatReport } from "./start.mjs";
import { readWorkspaceSettings } from "./workspace-settings.mjs";
import {
  withWorkspaceLifecycle,
  workspaceWakeControl,
} from "./workspace-lifecycle.mjs";

function hasVisiblePrompt(tmux, session, channel) {
  try {
    return (
      classifyPane(
        tmux(["capture-pane", "-p", "-t", session.pane]),
        channel,
      ) !== "none"
    );
  } catch {
    return false;
  }
}

async function stopFrontend(session, observe, ports, settings, pending) {
  const { role, harness, pane, id, state, reason } = session;
  const label = { role, harness };
  if (state === "missing" || state === "dead")
    return { ...label, state: "stopped", action: "already-stopped" };
  if (state === "unbound") return { ...label, state, action: "none" };
  if (state !== "live") return { ...label, state: "blocked", reason };

  const blocked = (problem) => ({
    ...label,
    state: "blocked",
    reason: `Pane ${pane}, conversation ${id}. ${problem}`,
  });
  const tmux = ports.tmux ?? runTmux;
  if (
    pending.has(session.role) ||
    hasVisiblePrompt(tmux, session, settings.claudeChannel)
  )
    return blocked("A known pending prompt needs to be handled in its client");
  for (let press = 0; press < 2; press++) {
    const current = observe(session);
    if (["dead", "missing"].includes(current?.state))
      return {
        ...label,
        state: "stopped",
        ...(press === 0 ? { action: "already-stopped" } : {}),
      };
    if (current?.state !== "live" || current.pane !== pane || current.id !== id)
      return blocked("Frontend identity changed before exit");

    try {
      // Use the client quit shortcut. Never type text or confirm a client prompt.
      tmux([
        "if-shell",
        "-F",
        "-t",
        pane,
        `#{&&:#{==:#{pane_current_command},${harness}},#{==:#{pane_in_mode},0}}`,
        `send-keys -t ${pane} C-d`,
      ]);
    } catch {
      return blocked("Could not request graceful exit");
    }
    if (press === 0) await (ports.sleep ?? delay)(100);
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    const actual = observe(session);
    if (["dead", "missing"].includes(actual?.state))
      return { ...label, state: "stopped" };
    if (attempt < 9) await (ports.sleep ?? delay)(250);
  }
  return blocked("Graceful exit did not complete. Check the client and retry");
}

export async function main(ports = {}, argv = process.argv.slice(2)) {
  const request = parseCommand(["stop", ...argv]);
  const output = ports.output ?? console.log;
  if (request.help) {
    output(helpText("stop"));
    return 0;
  }
  const root = realpathSync(request.root ?? process.cwd());
  assertOrdinaryWorkspace(root);
  const wake = workspaceWakeControl(root, ports);
  const roleList = readRoleList(ports, root);
  const layout = workspaceLayout(roleList);
  const { sessions: settings, deliveryStartup } = readWorkspaceSettings(
    root,
    ports.readFile,
  );
  const env = ports.env ?? process.env;
  const deliveryApps = listDeliveryApps({ ...ports, env }, root);
  const runnerApps = managedRunnerApps(deliveryApps, deliveryStartup);
  const runnerPorts = {
    dk: ports.dk ?? installedDk(deliveryApps, stopCommandTimeout),
    env,
  };
  const currentRoleList = () => {
    assertOrdinaryWorkspace(root);
    const current = readRoleList(ports, root);
    if (current.revision !== roleList.revision)
      throw new Error("Registry changed; re-plan before retrying stop");
    return current;
  };

  return withWorkspaceLifecycle(layout, () =>
    resumeLock(resolve(layout.varDir, "session-resume.lock"), async () => {
      currentRoleList();
      await wake.set(layout, true);
      output("Workspace wakes paused");
      const runners = runnerApps.map((app) => {
        currentRoleList();
        return stopManagedRunner(runnerPorts, root, app);
      });
      const observe = (previousSession) => {
        const sessions = observeRegisteredSessions(
          currentRoleList(),
          settings,
          ports,
          previousSession,
        );
        currentRoleList();
        return sessions;
      };
      const sessions = observe();
      const pending = sessions.some((session) => session.state === "live")
        ? (ports.pendingRoles ?? pendingQuestionRoles)(ports, root)
        : new Set();
      const report = [];
      for (const session of sessions)
        report.push(
          await stopFrontend(
            session,
            (previous) =>
              observe(previous).find(
                (current) => current.role === session.role,
              ),
            ports,
            settings,
            pending,
          ),
        );
      output(formatReport(report, runners));
      return [...report, ...runners].some(
        (item) => item.state === "blocked" || item.action === "blocked",
      )
        ? 1
        : 0;
    }),
  );
}
