// Run an upgrade of the kit, which replaces the code that sessions and the delivery runner use.
import type { LaunchConfig } from "../core/configuration/launch.ts";
import { errorMessage } from "../core/errors.ts";
import type { CrewList } from "./coordination.ts";
import { deliveryDiagnostics, deliverySources } from "./delivery/deliveryRunner.ts";
import { Refusal } from "./refusal.ts";
import { observeSessions } from "./sessions/observation.ts";
import { withLifecycleLock } from "./sessions/workspaceLifecycle.ts";
import type { SystemPorts } from "./types.ts";
import { workspaceLayout } from "./workspace.ts";
import { workspaceSettings } from "./workspaceSettings.ts";

/** The states of a session that does not run. A blocked one may run. */
const ENDED = new Set<unknown>(["dead", "missing"]);

/** Refuse while a session of CREW-LIST or the delivery runner runs, or when that is not certain. */
function assertStopped(ports: SystemPorts, crewList: CrewList, launch: LaunchConfig): void {
  const settings = workspaceSettings(crewList.root, launch);
  const unknown = (what: string, reason: string) =>
    new Refusal("running-unknown", `cannot tell whether ${what}: ${reason}`);
  let running: string[];
  try {
    running = observeSessions(crewList, settings, ports, Object.keys(crewList.sessions))
      .filter(({ state }) => !ENDED.has(state))
      .map(({ name, state }) => `${name} (${state})`);
  } catch (error) {
    throw unknown("sessions run", errorMessage(error));
  }
  if (running.length) {
    throw new Refusal(
      "workspace-running",
      `stop the sessions first, with crew stop --all outside them: ${running.join(", ")}`,
    );
  }
  if (!deliverySources(crewList.root, crewList, settings).length) {
    return;
  }
  const { runner } = deliveryDiagnostics(ports, crewList.root);
  if (runner.status === "running") {
    const stop = settings.deliveryManaged ? "crew stop --all" : "delivery-kit runner stop";
    throw new Refusal("workspace-running", `stop the delivery runner first, with ${stop}`);
  }
  if (runner.status !== "not running") {
    throw unknown("the delivery runner runs", String(runner.reason));
  }
}

/** Run OPERATION while nothing of the workspace runs, under the lock that keeps a start waiting. */
export function whileStopped<T>(
  ports: SystemPorts,
  crewList: CrewList,
  launch: LaunchConfig,
  operation: () => T,
): T {
  return withLifecycleLock(workspaceLayout(crewList), () => {
    assertStopped(ports, crewList, launch);
    return operation();
  });
}
