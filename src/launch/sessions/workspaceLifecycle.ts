import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { resolve } from "node:path";

import type { Layout } from "../types.ts";
import { errorMessage } from "../values.ts";

// flock exits 1 when another descriptor still holds the lock after the wait.
const FLOCK_CONFLICT = 1;

/** The error for a failed `flock`: contention, a missing flock, or another flock failure. */
export function lockFailure(path: string, error: unknown): Error {
  const { code, status, stderr } = error as NodeJS.ErrnoException & {
    status?: number | null;
    stderr?: Buffer | string;
  };
  if (status === FLOCK_CONFLICT) {
    return new Error(
      `Another workspace-kit command is changing sessions. Run this again when it ends (lock: ${path})`,
    );
  }
  if (code === "ENOENT") {
    return new Error("flock is not installed or not on PATH");
  }
  const detail = String(stderr ?? "").trim() || errorMessage(error);
  return new Error(`Cannot lock the workspace: ${detail}`);
}

/** How long a command waits for the lock. A Codex title hook holds it for a moment. */
const LIFECYCLE_WAIT_SECONDS = 10;
/** The wait of a detached stop or restart, which must not give up: longer than a stop holds the lock. */
export const LONG_WAIT_SECONDS = 7200;

/** Take the lifecycle lock of the workspace whose state is in STATE-DIR. The result is its descriptor. */
function lockWorkspace(stateDir: string, waitSeconds: number): number {
  const path = resolve(stateDir, "workspace-lifecycle.lock");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const fd = openSync(path, "a", 0o600);
  // The lock belongs to the open file, which flock's descriptor 3 shares, so it lasts until fd closes.
  try {
    execFileSync("flock", ["--wait", String(waitSeconds), "3"], {
      stdio: ["ignore", "pipe", "pipe", fd],
    });
  } catch (error) {
    closeSync(fd);
    throw lockFailure(path, error);
  }
  return fd;
}

/** Run OPERATION while no other command launches, ends, moves or rebinds a session of the workspace. */
export async function withWorkspaceLifecycle<T>(
  { stateDir }: Pick<Layout, "stateDir">,
  operation: () => Promise<T>,
  waitSeconds = LIFECYCLE_WAIT_SECONDS,
): Promise<T> {
  const fd = lockWorkspace(stateDir, waitSeconds);
  try {
    return await operation();
  } finally {
    closeSync(fd);
  }
}

/** As withWorkspaceLifecycle, for an OPERATION that waits for nothing. */
export function withLifecycleLock<T>(
  { stateDir }: Pick<Layout, "stateDir">,
  operation: () => T,
): T {
  const fd = lockWorkspace(stateDir, LIFECYCLE_WAIT_SECONDS);
  try {
    return operation();
  } finally {
    closeSync(fd);
  }
}
