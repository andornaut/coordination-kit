import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { resolve } from "node:path";

import type { Layout } from "./types.ts";
import { errorMessage } from "./values.ts";

// flock exits 1 when another descriptor still holds the lock after the wait.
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

/** How long a command waits for the lock. A Codex title hook holds it for a moment. */
const LIFECYCLE_WAIT_SECONDS = 10;
/** The wait of a detached stop or restart, which must not give up: longer than a stop holds the lock. */
export const LONG_WAIT_SECONDS = 7200;

/** Run OPERATION while no other command launches, ends, moves or rebinds a session of the workspace. */
export async function withWorkspaceLifecycle<T>(
  { stateDir }: Pick<Layout, "stateDir">,
  operation: () => Promise<T>,
  waitSeconds = LIFECYCLE_WAIT_SECONDS,
): Promise<T> {
  const path = resolve(stateDir, "workspace-lifecycle.lock");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const fd = openSync(path, "a", 0o600);
  try {
    // The lock belongs to the open file, which flock's descriptor 3 shares, so it lasts until fd closes.
    try {
      execFileSync("flock", ["--wait", String(waitSeconds), "3"], {
        stdio: ["ignore", "pipe", "pipe", fd],
      });
    } catch (error) {
      throw lockFailure(path, error);
    }
    return await operation();
  } finally {
    closeSync(fd);
  }
}
