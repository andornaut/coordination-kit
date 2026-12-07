// Bounded queue metadata only. Never load a thread, copy native inputs or mutate the queue.
import { performance } from "node:perf_hooks";

import { isRecord } from "../../../core/encoding/pyjson.ts";
import { isCanonicalUuid } from "../../../core/ids.ts";
import type { DeliveryDiagnostic } from "../../types.ts";
import { queueEntries, QueueInventoryError } from "../inventory.ts";
import { NativeTimeout, type RpcClient, RpcError } from "../rpc.ts";
import { lineage } from "./childHealth.ts";

const MAX_QUEUE_CALLS = 96;
const MAX_QUEUE_PAGES = 4;
const REQUEST_MS = 200;

export interface NativeQueueInventory {
  readonly status: "complete" | "partial" | "unavailable";
  /** Null when a full inventory could not be verified. */
  readonly count: number | null;
  /** Entries seen on fully validated pages, never an estimate of the total. */
  readonly observed: number;
  readonly pages: number;
  readonly reason: string | null;
  readonly method?: "thread/read" | "thread/queue/list";
  readonly rpcCode?: DeliveryDiagnostic["rpcCode"];
}

export interface ParentQueueInventory {
  readonly parent: NativeQueueInventory;
  readonly workers: Readonly<Record<string, NativeQueueInventory>>;
}

export function unavailableQueue(reason: string): NativeQueueInventory {
  return { count: null, observed: 0, pages: 0, reason, status: "unavailable" };
}

class QueueBudgetExhausted extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super("native queue collection budget exhausted");
    this.reason = reason;
  }
}

function queueFailure(
  error: unknown,
  observed: number,
  pages: number,
  method: NonNullable<NativeQueueInventory["method"]>,
): NativeQueueInventory {
  const reason =
    error instanceof QueueBudgetExhausted
      ? error.reason
      : error instanceof QueueInventoryError
        ? `native_queue_${error.reason.replaceAll("-", "_")}`
        : error instanceof NativeTimeout
          ? "native_queue_timeout"
          : error instanceof RpcError
            ? error.code === -32601 && method === "thread/queue/list"
              ? "native_queue_method_unsupported"
              : "native_queue_refused"
            : "native_queue_unavailable";
  const rpcCode = error instanceof RpcError ? error.code : undefined;
  return {
    count: null,
    method,
    observed,
    pages,
    reason,
    ...(rpcCode === undefined ? {} : { rpcCode }),
    status:
      pages > 0 || (error instanceof QueueInventoryError && error.partial)
        ? "partial"
        : "unavailable",
  };
}

async function inspectQueue(
  client: RpcClient,
  recipient: string,
  parent?: string,
): Promise<NativeQueueInventory> {
  let observed = 0;
  let pages = 0;
  let method: NonNullable<NativeQueueInventory["method"]> = "thread/queue/list";
  try {
    if (parent !== undefined) {
      method = "thread/read";
      const response = await client.call(method, { includeTurns: false, threadId: recipient });
      const thread = isRecord(response) ? response.thread : undefined;
      if (!lineage(parent, thread) || thread.id !== recipient) {
        return unavailableQueue("native_queue_worker_lineage_unverified");
      }
      if (
        !isRecord(thread.status) ||
        (thread.status.type !== "active" && thread.status.type !== "idle")
      ) {
        return unavailableQueue("native_queue_worker_not_live");
      }
    }
    method = "thread/queue/list";
    const entries = await queueEntries(client, recipient, MAX_QUEUE_PAGES, (count) => {
      observed = count;
      pages += 1;
    });
    return { count: entries.length, observed, pages, reason: null, status: "complete" };
  } catch (error) {
    return queueFailure(error, observed, pages, method);
  }
}

/**
 * Use the slot's remaining connection budget after the other collectors. Every parent goes
 * first. Worker candidates come only from this slot's parent-scoped active inventory.
 */
export async function collectNativeQueues(
  client: RpcClient,
  deadline: number,
  recipients: readonly string[],
  workerHealth: Readonly<Record<string, unknown>>,
): Promise<Record<string, ParentQueueInventory>> {
  const parents = new Set(recipients);
  let calls = 0;
  const bounded: RpcClient = {
    call(method, params) {
      const now = performance.now();
      if (now >= deadline) {
        throw new QueueBudgetExhausted("native_queue_deadline_exhausted");
      }
      if (calls >= MAX_QUEUE_CALLS) {
        throw new QueueBudgetExhausted("native_queue_call_budget_exhausted");
      }
      calls += 1;
      return client.call(method, params, Math.min(deadline, now + REQUEST_MS));
    },
    close() {},
  };
  const result: Record<string, ParentQueueInventory> = {};
  for (const parent of parents) {
    // The existing RPC connection processes requests in order.
    // eslint-disable-next-line no-await-in-loop
    result[parent] = { parent: await inspectQueue(bounded, parent), workers: {} };
  }
  for (const parent of parents) {
    const health = workerHealth[parent];
    if (
      !isRecord(health) ||
      health.provenance !== "native_protocol" ||
      !Array.isArray(health.live_children)
    ) {
      continue;
    }
    const workers: Record<string, NativeQueueInventory> = {};
    for (const id of new Set(health.live_children.filter(isCanonicalUuid))) {
      if (!parents.has(id)) {
        // eslint-disable-next-line no-await-in-loop
        workers[id] = await inspectQueue(bounded, id, parent);
      }
    }
    result[parent] = { ...result[parent]!, workers };
  }
  return result;
}
