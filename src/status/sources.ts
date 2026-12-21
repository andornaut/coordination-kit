// Read the coordinator's status projections in one consistent, read-only snapshot.
import type { Layout } from "../core/configuration/layout.ts";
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
import { retiredApps } from "../store/retirements.ts";
import { StoreError, type UnreadMessage } from "../store/types.ts";
import { readWorkRecords, type WorkRecord } from "../store/work-records/work.ts";

type StoreSourceState =
  | { readonly status: "available" }
  | { readonly status: "absent" }
  | { readonly status: "unavailable"; readonly reason: string };

export interface StoreWorkSnapshot {
  readonly state: StoreSourceState;
  /** Work records keyed by their stored app name and ID: `app\nid`. */
  readonly records: ReadonlyMap<string, WorkRecord>;
  readonly questions: readonly QuestionView[];
  readonly holds: readonly HoldView[];
  /** The apps the journal records as retired. */
  readonly retired: ReadonlySet<string>;
  readonly unread: readonly UnreadMessage[];
  /** Roles whose latest wake was refused because their channel server is stale. */
  readonly staleChannels: readonly StaleChannel[];
  /** The error that made the store unavailable. */
  readonly failure?: unknown;
}

/** Why an unavailable store could not be read: a store refusal code, else `store-unreadable`. */
export function storeUnavailableReason(error: unknown): string {
  return error instanceof StoreError ? error.code : "store-unreadable";
}

function empty(state: StoreSourceState, failure?: unknown): StoreWorkSnapshot {
  return {
    ...(failure === undefined ? {} : { failure }),
    holds: [],
    questions: [],
    records: new Map(),
    retired: new Set(),
    staleChannels: [],
    state,
    unread: [],
  };
}

export function snapshotStoreWork(store: Store): StoreWorkSnapshot {
  return {
    holds: listHolds(store, { states: ["active"] }),
    questions: listQuestions(store),
    records: readWorkRecords(store),
    retired: retiredApps(store),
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
