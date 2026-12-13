import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  loadLayout,
  readRegistry,
} from "@andornaut/coordination-kit/build/registry";
import * as coordination from "@andornaut/coordination-kit/build/shared";
import {
  installedDk,
  managedRunnerApps,
  stopCommandTimeout,
  stopManagedRunner,
} from "./delivery-runner.mjs";
import { assertOrdinaryWorkspace } from "./retired-admission.mjs";
import { observeRegisteredSlots } from "./session-observation.mjs";
import { resumeLock } from "./sessions.mjs";
import { formatReport } from "./start.mjs";
import { readWorkspaceSettings } from "./workspace-settings.mjs";

const usage = [
  "Usage: workspace-kit stop [--root PATH]",
  "",
  "Pause workspace wakes and stop managed delivery lanes after they drain.",
  "Verify registered frontends and report any that need an operator to exit.",
].join("\n");

function stoppedSlot(slot) {
  const { role, harness, state } = slot;
  if (state === "missing" || state === "dead")
    return { role, harness, state, action: "already-stopped" };
  const target =
    slot.pane && slot.id ? `Pane ${slot.pane}, conversation ${slot.id}. ` : "";
  return {
    role,
    harness,
    state: "blocked",
    reason:
      slot.reason ??
      `${target}Confirm the session is idle and clear in its client, then use /exit and retry`,
  };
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
  const setWakePaused =
    ports.setWakePaused ?? coordination.setWorkspaceWakePaused;
  if (typeof setWakePaused !== "function")
    throw new Error(
      "Installed Coordination Kit lacks workspace wake pause support",
    );

  const root = realpathSync(values.root ?? process.cwd());
  assertOrdinaryWorkspace(root);
  const layout = (ports.loadLayout ?? loadLayout)(root);
  const read = ports.readRegistry ?? readRegistry;
  const registry = read(layout);
  const { sessions, deliveryStartup } = readWorkspaceSettings(
    root,
    ports.readFile,
  );
  const apps = layout.config.apps ?? layout.config.games;
  for (const app of Object.keys(deliveryStartup))
    if (!Object.hasOwn(apps, app))
      throw new Error(`Unknown app in deliveryStartup: ${app}`);
  const runnerApps = managedRunnerApps(
    apps,
    registry,
    deliveryStartup,
    Object.keys(registry.roles),
  );
  const runnerPorts = {
    dk: ports.dk ?? installedDk(layout, stopCommandTimeout),
    env: ports.env ?? process.env,
  };
  const currentRegistry = () => {
    assertOrdinaryWorkspace(root);
    const current = read(layout);
    if (current.revision !== registry.revision)
      throw new Error("Registry changed; re-plan before retrying stop");
    return current;
  };

  return resumeLock(resolve(layout.varDir, "session-resume.lock"), async () => {
    currentRegistry();
    await setWakePaused(layout, true);
    output("Workspace wakes paused");
    const runners = runnerApps.map((app) => {
      currentRegistry();
      return stopManagedRunner(runnerPorts, root, app);
    });
    const slots = observeRegisteredSlots(
      layout,
      currentRegistry(),
      sessions,
      ports,
    );
    const report = slots.map(stoppedSlot);
    output(formatReport(report, runners));
    return [...report, ...runners].some(
      (item) => item.state === "blocked" || item.action === "blocked",
    )
      ? 1
      : 0;
  });
}
