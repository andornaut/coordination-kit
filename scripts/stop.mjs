import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  pendingQuestionRoles,
  readRoleList,
  workspaceLayout,
} from "./coordination-cli.mjs";
import {
  deliveryLanes,
  installedDk,
  managedRunnerApps,
  stopCommandTimeout,
  stopManagedRunner,
} from "./delivery-runner.mjs";
import { assertOrdinaryWorkspace } from "./retired-admission.mjs";
import { observeRegisteredSlots, runTmux } from "./session-observation.mjs";
import { resumeLock } from "./sessions.mjs";
import { classifyPane, formatReport } from "./start.mjs";
import { readWorkspaceSettings } from "./workspace-settings.mjs";
import {
  withWorkspaceLifecycle,
  workspaceWakeControl,
} from "./workspace-lifecycle.mjs";

const usage = [
  "Usage: workspace-kit stop [--root PATH]",
  "",
  "Pause workspace wakes and stop managed delivery lanes after they drain.",
  "Gracefully exit exact registered frontends and verify they have stopped.",
].join("\n");

function hasVisiblePrompt(tmux, slot, channel) {
  try {
    return (
      classifyPane(tmux(["capture-pane", "-p", "-t", slot.pane]), channel) !==
      "none"
    );
  } catch {
    return false;
  }
}

async function stopFrontend(slot, observe, ports, settings, pending) {
  const { role, harness, pane, id, state, reason } = slot;
  const label = { role, harness };
  if (state === "missing" || state === "dead")
    return { ...label, state: "stopped", action: "already-stopped" };
  if (state !== "live") return { ...label, state: "blocked", reason };

  const blocked = (problem) => ({
    ...label,
    state: "blocked",
    reason: `Pane ${pane}, conversation ${id}. ${problem}`,
  });
  const tmux = ports.tmux ?? runTmux;
  if (
    pending.has(slot.role) ||
    hasVisiblePrompt(tmux, slot, settings.claudeChannel)
  )
    return blocked("A known pending prompt needs to be handled in its client");
  for (let press = 0; press < 2; press++) {
    const current = observe(slot);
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
    const actual = observe(slot);
    if (["dead", "missing"].includes(actual?.state))
      return { ...label, state: "stopped" };
    if (attempt < 9) await (ports.sleep ?? delay)(250);
  }
  return blocked("Graceful exit did not complete. Check the client and retry");
}

export async function main(ports = {}, argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const output = ports.output ?? console.log;
  if (values.help) {
    output(usage);
    return 0;
  }
  const root = realpathSync(values.root ?? process.cwd());
  assertOrdinaryWorkspace(root);
  const wake = workspaceWakeControl(root, ports);
  const roleList = readRoleList(ports, root);
  const layout = workspaceLayout(roleList);
  const { sessions, deliveryStartup } = readWorkspaceSettings(
    root,
    ports.readFile,
  );
  const env = ports.env ?? process.env;
  const lanes = deliveryLanes({ ...ports, env }, root);
  const runnerApps = managedRunnerApps(lanes, deliveryStartup);
  const runnerPorts = {
    dk: ports.dk ?? installedDk(lanes, stopCommandTimeout),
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
      const observe = (previousSlot) => {
        const slots = observeRegisteredSlots(
          currentRoleList(),
          sessions,
          ports,
          previousSlot,
        );
        currentRoleList();
        return slots;
      };
      const slots = observe();
      const pending = slots.some((slot) => slot.state === "live")
        ? (ports.pendingRoles ?? pendingQuestionRoles)(ports, root)
        : new Set();
      const report = [];
      for (const slot of slots)
        report.push(
          await stopFrontend(
            slot,
            (previous) =>
              observe(previous).find((current) => current.role === slot.role),
            ports,
            sessions,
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
