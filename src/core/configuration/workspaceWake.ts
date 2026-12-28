// The workspace wake pause. `wake pause` and `wake resume` change it under the exclusive lock; a
// wake takes a shared lease only while it can reach a native recipient.
import { lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { fsyncDirectory, writeJsonDurable } from "../files/durable.ts";
import { holdLockAsync, LockBusy, withLock } from "../files/lock.ts";
import type { Layout } from "./layout.ts";

type Workspace = Pick<Layout, "varDir">;

/** The file that exists while wakes are paused. */
export function wakePauseFile({ varDir }: Workspace): string {
  return join(varDir, "workspace-wakes-paused.json");
}

function lockPath({ varDir }: Workspace): string {
  mkdirSync(varDir, { mode: 0o700, recursive: true });
  return join(varDir, "workspace-wakes.lock");
}

/** The pause marker's presence is the fence. An unreadable marker cannot clear it. */
export function workspaceWakePaused(layout: Workspace): boolean {
  try {
    return lstatSync(wakePauseFile(layout), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

/** Serialize a workspace stop or start boundary with every in-flight automatic wake. */
export async function setWorkspaceWakePaused(layout: Workspace, paused: boolean): Promise<void> {
  const lock = await holdLockAsync(lockPath(layout), { timeoutSeconds: 30 });
  const path = wakePauseFile(layout);
  try {
    const present = lstatSync(path, { throwIfNoEntry: false }) !== undefined;
    if (paused && !present) {
      writeJsonDurable(path, { schema: 1 });
    } else if (!paused && present) {
      unlinkSync(path);
      fsyncDirectory(layout.varDir);
    }
  } finally {
    lock.release();
  }
}

/** Submit a wake only with a shared lease and a clear workspace. Skip during a transition. */
export function withWorkspaceWake<T>(layout: Workspace, send: () => T): T | undefined {
  let acquired = false;
  try {
    return withLock(
      lockPath(layout),
      () => {
        acquired = true;
        return workspaceWakePaused(layout) ? undefined : send();
      },
      { nonBlocking: true, shared: true },
    );
  } catch (error) {
    // Only a pause or resume in progress skips the wake; any other lock failure is an error.
    if (acquired || !(error instanceof LockBusy)) {
      throw error;
    }
    return undefined;
  }
}
