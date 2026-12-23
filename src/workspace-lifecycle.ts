import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { wakeControl } from "./coordination-cli.ts";
import type { Layout, Ports, WakeControl } from "./types.ts";
import { errorMessage } from "./values.ts";

// Coordination Kit owns the wake pause state; Workspace Kit drives it through the CLI.
export function workspaceWakeControl(root: string, ports: Ports): WakeControl {
  if (ports.wakePaused || ports.setWakePaused) {
    return { paused: ports.wakePaused, set: ports.setWakePaused };
  }
  return wakeControl(ports, root);
}

// flock --nonblock exits 1 when another descriptor holds the lock.
const FLOCK_CONFLICT = 1;

/** The error for a failed `flock`: contention, a missing flock, or another flock failure. */
export function lockFailure(path: string, error: unknown): Error {
  const { code, status, stderr } = error as NodeJS.ErrnoException & {
    status?: number | null;
    stderr?: Buffer | string;
  };
  if (status === FLOCK_CONFLICT) {
    return new Error(`Resume lock unavailable: another Workspace Kit command holds ${path}`);
  }
  if (code === "ENOENT") {
    return new Error("Resume lock failed: flock is not installed or not on PATH");
  }
  const detail = String(stderr ?? "").trim() || errorMessage(error);
  return new Error(`Resume lock failed: flock could not lock ${path}: ${detail}`);
}

export async function resumeLock<T>(
  path: string,
  action: () => T | Promise<T>,
  waitSeconds = 0,
): Promise<T> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, "a", 0o600);
  try {
    // flock's duplicated descriptor shares this open-file description until close/exit.
    try {
      execFileSync(
        "flock",
        [...(waitSeconds ? ["--wait", String(waitSeconds)] : ["--nonblock"]), "3"],
        {
          stdio: ["ignore", "pipe", "pipe", fd],
        },
      );
    } catch (error) {
      throw lockFailure(path, error);
    }
    return await action();
  } finally {
    closeSync(fd);
  }
}

/** How long a command waits for the lock. A Codex title hook holds it for a moment. */
const LIFECYCLE_WAIT_SECONDS = 10;

/** Run OPERATION while no other command launches, ends, moves or rebinds a session of the workspace. */
export function withWorkspaceLifecycle<T>(
  { stateDir }: Pick<Layout, "stateDir">,
  operation: () => Promise<T>,
  waitSeconds = LIFECYCLE_WAIT_SECONDS,
): Promise<T> {
  return resumeLock(resolve(stateDir, "workspace-lifecycle.lock"), operation, waitSeconds);
}
