// The spawn parent of one Codex thread, read from the local Codex control socket.
import { digest, isRecord } from "../../core/encoding/pyjson.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { lineage } from "./collectors/childHealth.ts";
import type { RpcClient } from "./rpc.ts";

export interface CodexSpawn {
  /** The child thread the app-server read. */
  readonly threadId: string;
  /** The thread that spawned it. */
  readonly parentThreadId: string;
  /** sha256 of the canonical lineage fields of the native row. */
  readonly evidenceSha256: string;
}

/**
 * Read `threadId` with `thread/read` and return its exact spawn parent, under the same lineage
 * rule the review's worker collector applies. A root thread, a mismatched row or a malformed
 * response returns null. Transport failures propagate to the caller.
 */
export async function readCodexSpawn(
  client: RpcClient,
  threadId: string,
  deadline: number,
): Promise<CodexSpawn | null> {
  if (!isCanonicalUuid(threadId)) {
    return null;
  }
  const response = await client.call("thread/read", { includeTurns: false, threadId }, deadline);
  const row = isRecord(response) ? response.thread : null;
  if (!isRecord(row) || row.id !== threadId) {
    return null;
  }
  const parent = row.parentThreadId;
  if (!isCanonicalUuid(parent) || parent === threadId || !lineage(parent, row)) {
    return null;
  }
  return {
    evidenceSha256: digest({
      id: threadId,
      method: "thread/read",
      parentThreadId: parent,
      source: row.source ?? null,
    }),
    parentThreadId: parent,
    threadId,
  };
}
