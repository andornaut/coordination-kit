// Replace the kit installed at a root. Sessions may run: they load the kit's files when they start,
// and their later commands find the new copy at the same path.
import { deliveryDiagnostics } from "./delivery/deliveryRunner.ts";
import { Refusal } from "./refusal.ts";
import { withLifecycleLock } from "./sessions/workspaceLifecycle.ts";
import type { SystemPorts } from "./types.ts";
import { workspaceLayout } from "./workspace.ts";
import { readWorkspaceSettings } from "./workspaceSettings.ts";

/**
 * Run OPERATION, which replaces the kit of ROOT, while no command starts or stops sessions, which
 * would start processes from the files. A managed runner calls the kit's CLI whenever it has
 * something to report, so it must not run, and it is a refusal too when that is not certain.
 */
export function whileReplaceable<T>(ports: SystemPorts, root: string, operation: () => T): T {
  return withLifecycleLock(workspaceLayout({ root }), () => {
    if (readWorkspaceSettings(root).deliveryManaged) {
      const { runner } = deliveryDiagnostics(ports, root);
      if (runner.status === "running") {
        throw new Refusal(
          "runner-running",
          "stop the delivery runner first, with delivery-kit runner stop; session start starts it again",
        );
      }
      if (runner.status !== "not running" || runner.runnerLockHeld !== false) {
        throw new Refusal(
          "runner-unknown",
          `cannot tell whether the delivery runner runs: ${String(runner.reason)}`,
        );
      }
    }
    return operation();
  });
}
