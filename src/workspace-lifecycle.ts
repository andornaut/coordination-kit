import { resolve } from "node:path";

import { wakeControl } from "./coordination-cli.ts";
import { resumeLock } from "./sessions.ts";
import type { Layout, Ports, WakeControl } from "./types.ts";

// Coordination Kit owns the wake pause state; Workspace Kit drives it through the CLI.
export function workspaceWakeControl(root: string, ports: Ports): WakeControl {
  if (ports.wakePaused || ports.setWakePaused) {
    return { paused: ports.wakePaused, set: ports.setWakePaused };
  }
  return wakeControl(ports, root);
}

// Keep the whole start/stop operation outside the narrower session resume lock.
export function withWorkspaceLifecycle<T>(
  { stateDir }: Pick<Layout, "stateDir">,
  operation: () => Promise<T>,
): Promise<T> {
  return resumeLock(resolve(stateDir, "workspace-lifecycle.lock"), operation);
}
