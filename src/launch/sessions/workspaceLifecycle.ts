// The lock of the commands that launch, end, move or rebind sessions.
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

import { holdLockAsync, LockBusy, LockMissing, withLock } from "../../core/files/lock.ts";
import type { Layout } from "../types.ts";

/** How long a command waits for the lock. A Codex title hook holds it for a moment. */
const LIFECYCLE_WAIT_SECONDS = 10;
/** The wait of a detached command, which must not give up: longer than a stop holds the lock. */
export const LONG_WAIT_SECONDS = 7200;

type State = Pick<Layout, "stateDir">;

const lockFile = ({ stateDir }: State): string => resolve(stateDir, "lifecycle.lock");

function lockPath(state: State): string {
  mkdirSync(state.stateDir, { recursive: true, mode: 0o700 });
  return lockFile(state);
}

/** Whether a command holds the lock now. It waits for nothing and creates no file. */
export async function lifecycleBusy(state: State): Promise<boolean> {
  try {
    const options = { nonBlocking: true, readOnly: true, shared: true };
    (await holdLockAsync(lockFile(state), options)).release();
    return false;
  } catch (error) {
    if (error instanceof LockMissing) {
      return false;
    }
    if (error instanceof LockBusy) {
      return true;
    }
    throw error;
  }
}

/** Another command holds the lock. */
export class LifecycleBusy extends Error {}

/** ERROR, or for a lock that another command holds, what to do about it. */
const lockFailure = (error: unknown): unknown =>
  error instanceof LockBusy
    ? new LifecycleBusy(
        `Another command is changing sessions. Run this again when it ends (lock: ${error.path})`,
      )
    : error;

/** Run OPERATION while no other command launches, ends, moves or rebinds a session of the root. */
export async function withWorkspaceLifecycle<T>(
  state: State,
  operation: () => Promise<T>,
  timeoutSeconds = LIFECYCLE_WAIT_SECONDS,
): Promise<T> {
  const lock = await holdLockAsync(lockPath(state), { timeoutSeconds }).catch((error: unknown) => {
    throw lockFailure(error);
  });
  try {
    return await operation();
  } finally {
    lock.release();
  }
}

/** As withWorkspaceLifecycle, for an OPERATION that waits for nothing. */
export function withLifecycleLock<T>(state: State, operation: () => T): T {
  try {
    return withLock(lockPath(state), operation, { timeoutSeconds: LIFECYCLE_WAIT_SECONDS });
  } catch (error) {
    throw lockFailure(error);
  }
}
