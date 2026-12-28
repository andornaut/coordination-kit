// The store views `status` and the work inventory read, in one consistent, read-only snapshot.
import type { Layout } from "../core/configuration/layout.ts";
import { Store } from "../store/db.ts";
import { listQuestions, type QuestionView } from "../store/decisions/questions.ts";
import { unreadMessages } from "../store/messages/wakeEvidence.ts";
import { StoreError, type UnreadMessage } from "../store/types.ts";
import { readWorkRecords, type WorkRecord } from "../store/work-records/work.ts";

type StoreSourceState =
  | { readonly status: "available" }
  | { readonly status: "absent" }
  | { readonly status: "unavailable"; readonly reason: string };

export interface StoreWorkSnapshot {
  readonly state: StoreSourceState;
  /** Work records keyed by their stored project name and ID: `project\nid`. */
  readonly records: ReadonlyMap<string, WorkRecord>;
  readonly questions: readonly QuestionView[];
  readonly unread: readonly UnreadMessage[];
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
    questions: [],
    records: new Map(),
    state,
    unread: [],
  };
}

function snapshotStoreWork(store: Store): StoreWorkSnapshot {
  return {
    questions: listQuestions(store),
    records: readWorkRecords(store),
    state: { status: "available" },
    unread: unreadMessages(store, null),
  };
}

/** Read projections without creating or migrating state. */
export function readStoreWork(layout: Layout): StoreWorkSnapshot {
  let store: Store | null = null;
  try {
    store = Store.readLayout(layout);
    return store === null ? empty({ status: "absent" }) : snapshotStoreWork(store);
  } catch (error) {
    return empty({ reason: storeUnavailableReason(error), status: "unavailable" }, error);
  } finally {
    store?.close();
  }
}
