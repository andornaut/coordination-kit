// Read the coordinator's status projections in one consistent, read-only snapshot.
import type { Layout } from "../core/configuration/layout.ts";
import { StateRootError } from "../core/configuration/stateDirectory.ts";
import { Store } from "../store/db.ts";
import {
  type HoldView,
  listHolds,
  listQuestions,
  type QuestionView,
} from "../store/decisions/questions.ts";
import {
  type StaleChannel,
  staleChannels,
  unreadMessages,
} from "../store/messages/wakeEvidence.ts";
import { StoreError, type UnreadMessage } from "../store/types.ts";
import { upgradeHistory } from "../store/upgrade.ts";
import { readRequests, type RequestRecord } from "../store/work-records/requests.ts";
import { readWorkRecords, type WorkRecord } from "../store/work-records/work.ts";

type StoreSourceState =
  | { readonly status: "available" }
  | { readonly status: "absent" }
  | { readonly status: "unavailable"; readonly reason: string };

export interface StoreWorkSnapshot {
  readonly state: StoreSourceState;
  /** Work records keyed by their stored app name and ID: `app\nid`. */
  readonly records: ReadonlyMap<string, WorkRecord>;
  readonly unattachedChildren?: ReadonlyMap<string, WorkRecord["children"]>;
  /** Requests imported from the retired request ledger, by ID. */
  readonly requests: ReadonlyMap<string, RequestRecord>;
  readonly questions: readonly QuestionView[];
  readonly holds: readonly HoldView[];
  readonly unread: readonly UnreadMessage[];
  /** Roles whose latest wake was refused because their channel server is stale. */
  readonly staleChannels: readonly StaleChannel[];
  /** Whether a landing or close at this time predates Coordination Kit 20 on the store. */
  readonly predatesUpgrade: (at: string) => boolean;
  /** The error that made the store unavailable. */
  readonly failure?: unknown;
}

/**
 * Why an unavailable store could not be read: the refusal code of a store or state-directory
 * error, else `store-unreadable`.
 */
export function storeUnavailableReason(error: unknown): string {
  return error instanceof StoreError || error instanceof StateRootError
    ? error.code
    : "store-unreadable";
}

function empty(state: StoreSourceState, failure?: unknown): StoreWorkSnapshot {
  return {
    ...(failure === undefined ? {} : { failure }),
    holds: [],
    predatesUpgrade: () => false,
    questions: [],
    records: new Map(),
    requests: new Map(),
    staleChannels: [],
    state,
    unread: [],
  };
}

export function snapshotStoreWork(store: Store): StoreWorkSnapshot {
  const { index } = store;
  return {
    holds: listHolds(store, { states: ["active"] }),
    predatesUpgrade: upgradeHistory(store),
    questions: listQuestions(store),
    records: readWorkRecords(store),
    requests: new Map(readRequests(index).map((request) => [request.id, request])),
    staleChannels: staleChannels(store),
    state: { status: "available" },
    unread: unreadMessages(store, null),
  };
}

/** Read projections without creating or migrating state. A selected snapshot is caller-owned. */
export function readStoreWork(env: NodeJS.ProcessEnv, layout: Layout): StoreWorkSnapshot {
  let store: Store | null = null;
  try {
    store = Store.readLayout({ env }, layout);
    return store === null ? empty({ status: "absent" }) : snapshotStoreWork(store);
  } catch (error) {
    return empty({ reason: storeUnavailableReason(error), status: "unavailable" }, error);
  } finally {
    store?.close();
  }
}
