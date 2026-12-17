import { resolve } from "node:path";
import { wakeControl } from "./coordination-cli.mjs";
import { resumeLock } from "./sessions.mjs";

// Coordination Kit owns the wake pause state; Workspace Kit drives it through the CLI.
export function workspaceWakeControl(root, ports) {
  if (ports.wakePaused || ports.setWakePaused)
    return { paused: ports.wakePaused, set: ports.setWakePaused };
  return wakeControl(ports, root);
}

// Keep the whole start/stop operation outside the narrower session resume lock.
export function withWorkspaceLifecycle(layout, operation) {
  return resumeLock(
    resolve(layout.stateDir, "workspace-lifecycle.lock"),
    operation,
  );
}
