// Only an explicit archived listing proves archival. A missing read, an idle thread and
// a name collision are never evidence that a healthy binding should move.
import { isRecord } from "../../core/encoding/pyjson.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { isRootRecipient, readRecipient, ROOT_SOURCES, threadInputUnavailable } from "./queue.ts";
import { type RpcClient, RpcError } from "./rpc.ts";

/** A thread listing that could not establish a complete, well-formed inventory. */
export class ThreadInventoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ThreadInventoryError";
  }
}

interface Scope {
  readonly cwd: string;
  readonly project: string;
}

function inScope(scope: Scope, thread: Record<string, unknown>): boolean {
  return (
    thread.cwd === scope.cwd && (thread.projectId == null || thread.projectId === scope.project)
  );
}

async function inventory(client: RpcClient, scope: Scope, archived: boolean) {
  const names = new Map<string, string | null>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < 100; page++) {
    // Each page depends on the previous cursor.
    // eslint-disable-next-line no-await-in-loop
    const result: unknown = await client.call("thread/list", {
      archived,
      cwd: scope.cwd,
      limit: 100,
      modelProviders: [],
      sourceKinds: ROOT_SOURCES,
      ...(cursor === null ? {} : { cursor }),
    });
    if (
      !isRecord(result) ||
      !Array.isArray(result.data) ||
      result.data.length > 100 ||
      result.truncated ||
      result.hasMore
    ) {
      break;
    }
    for (const row of result.data as unknown[]) {
      if (
        !isRecord(row) ||
        !isCanonicalUuid(row.id) ||
        !isRootRecipient(row, row.id) ||
        !inScope(scope, row) ||
        names.has(row.id) ||
        (row.archived !== undefined && row.archived !== archived) ||
        (row.name !== null && typeof row.name !== "string")
      ) {
        throw new ThreadInventoryError("unverified thread inventory");
      }
      names.set(row.id, row.name);
    }
    const next: unknown = result.nextCursor;
    if (next === null) {
      return names;
    }
    if (typeof next !== "string" || !next || cursors.has(next)) {
      break;
    }
    cursors.add(next);
    cursor = next;
  }
  throw new ThreadInventoryError("incomplete thread inventory");
}

export async function standaloneWakeBinding(
  client: RpcClient,
  scope: Scope,
  current: string,
): Promise<{ conversation: string } | { reason: string }> {
  // An ordinary wake only probes direct input. A refused read can trigger a lookup,
  // but only a complete inventory may establish an archived identity.
  const original = await readRecipient(client, current).catch((error: unknown) => {
    if (!(error instanceof RpcError)) {
      throw error;
    }
    return null;
  });
  if (original !== null) {
    if (!isRootRecipient(original, current)) {
      return { reason: "codex-recipient-unverified" };
    }
    if (original.canAcceptDirectInput === true) {
      return { conversation: current };
    }
    // An unloaded thread can omit the input flag or return null. This permits
    // the archive lookup only. The replacement must still explicitly accept input.
    const unloaded =
      original.canAcceptDirectInput == null &&
      isRecord(original.status) &&
      original.status.type === "notLoaded";
    if ((!unloaded && original.canAcceptDirectInput !== false) || !inScope(scope, original)) {
      return { reason: "codex-recipient-unverified" };
    }
  }
  const archived = await inventory(client, scope, true);
  const live = await inventory(client, scope, false);
  if (live.has(current)) {
    return archived.has(current) ? { reason: "codex-archive-conflict" } : { conversation: current };
  }
  if (!archived.has(current)) {
    return { reason: "codex-archive-unverified" };
  }
  const name = archived.get(current);
  if (!name?.trim() || (original?.name !== undefined && original.name !== name)) {
    return { reason: "codex-archive-title-unverified" };
  }
  const matches = [...live].filter(([, title]) => title === name);
  if (!matches.length) {
    return { reason: "codex-replacement-missing" };
  }
  if (matches.length !== 1) {
    return { reason: "codex-replacement-ambiguous" };
  }
  const [conversation] = matches[0]!;
  if (archived.has(conversation)) {
    return { reason: "codex-archive-conflict" };
  }
  const thread = await readRecipient(client, conversation);
  if (
    !isRootRecipient(thread, conversation) ||
    !inScope(scope, thread) ||
    thread.name !== name ||
    (thread.archived !== undefined && thread.archived !== false)
  ) {
    return { reason: "codex-replacement-unverified" };
  }
  const diagnostic = await threadInputUnavailable(client, conversation, thread);
  return diagnostic === null ? { conversation } : { reason: "codex-replacement-input-unavailable" };
}
