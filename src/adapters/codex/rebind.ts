// A reset thread must be explicitly loaded, unnamed and in the workspace root, which groups the
// conversations, or in the role's checkout, where one is until it is grouped.
import { isCanonicalUuid } from "../../core/ids.ts";
import { isRecord } from "../../core/validate.ts";
import { isRootRecipient, readRecipient } from "./queue.ts";
import type { RpcClient } from "./rpc.ts";

/** How long after its start a thread that has a turn can still be the one of a reset. */
const RESET_SECONDS = 10 * 60;

export async function verifyResetThread(
  client: RpcClient,
  input: {
    readonly from: string;
    readonly thread: string;
    readonly cwd: string;
    readonly root: string;
    /** The time, in milliseconds. */
    readonly now: number;
  },
): Promise<string | null> {
  const predecessor = await readRecipient(client, input.from);
  if (
    !isRootRecipient(predecessor, input.from) ||
    (predecessor.cwd !== input.cwd && predecessor.cwd !== input.root) ||
    (predecessor.projectId != null && !isCanonicalUuid(predecessor.projectId))
  ) {
    return "predecessor does not match the role's exact checkout and root";
  }
  const thread = await readRecipient(client, input.thread);
  if (
    !isRootRecipient(thread, input.thread) ||
    (thread.archived !== undefined && thread.archived !== false)
  ) {
    return "thread is not an exact live root";
  }
  if (thread.name !== null) {
    return "thread is not unnamed";
  }
  // `/resume` shows an older thread, which has turns, in the same way as a reset shows its new one.
  const { createdAt, preview } = thread;
  if (
    typeof createdAt === "number" &&
    typeof preview === "string" &&
    preview !== "" &&
    input.now / 1000 - createdAt > RESET_SECONDS
  ) {
    return "thread is an earlier conversation, not one that a reset just started";
  }
  if (
    (thread.cwd !== input.cwd && thread.cwd !== input.root) ||
    (thread.projectId != null && thread.projectId !== predecessor.projectId)
  ) {
    return "thread does not match the role's checkout and project";
  }
  if (
    !isRecord(thread.status) ||
    (thread.status.type !== "idle" && thread.status.type !== "active")
  ) {
    return "thread is not loaded";
  }
  const loaded = await loadedThreads(client);
  return loaded === null
    ? "loaded thread inventory is unverified"
    : loaded.has(input.thread)
      ? null
      : "thread is absent from the loaded inventory";
}

/**
 * The threads the app server lists as loaded, paging through the inventory; null when the
 * inventory cannot be verified.
 */
export async function loadedThreads(client: RpcClient): Promise<Set<string> | null> {
  const threads = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < 100; page++) {
    // Each page depends on the previous cursor.
    // eslint-disable-next-line no-await-in-loop
    const result: unknown = await client.call("thread/loaded/list", {
      limit: 100,
      ...(cursor === null ? {} : { cursor }),
    });
    if (
      !isRecord(result) ||
      !Array.isArray(result.data) ||
      !result.data.every(isCanonicalUuid) ||
      result.truncated ||
      result.hasMore
    ) {
      return null;
    }
    for (const thread of result.data) {
      threads.add(thread);
    }
    const next: unknown = result.nextCursor;
    if (next === null) {
      return threads;
    }
    if (typeof next !== "string" || next === "" || cursors.has(next)) {
      return null;
    }
    cursors.add(next);
    cursor = next;
  }
  return null;
}
