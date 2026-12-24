// `store prune`: replace the journal with the events that still carry live state and, with a
// cutoff, those of the records that ended at or after it. `summary close` removes the events of the
// work it deletes.
import { type StoreServiceContext, withStore } from "../context.ts";
import type { Store } from "../db.ts";
import { payloadText } from "../eventCodec.ts";
import { isOpenMessageState } from "../messages/states.ts";
import { WORK_KINDS } from "../projections/work.ts";
import type { StoredEvent } from "../types.ts";

const WORK: ReadonlySet<string> = new Set(WORK_KINDS);

/**
 * Whether a recorded event still carries live state, judged by its view under current names. Open
 * messages keep their send and takes, an outstanding wake its events, a session its latest
 * session and an open work item its records. A finished work item keeps only its finish, which
 * closes it whatever its work file says. Closed messages, settled wakes and earlier sessions go.
 * Every other kind stays: questions number their IDs from the records they keep.
 *
 * With `before`, a record goes only when it ended before it: a message by its close, a finished
 * item by its finish, a wake by its attempt and an earlier session by its start. A later inbox read
 * stays, since it settles the wakes before it.
 */
function liveEvent(store: Store, before: string | null): (event: StoredEvent) => boolean {
  const { index } = store;
  const recent = (at: unknown) => before !== null && typeof at === "string" && at >= before;
  const kept = (id: unknown) => {
    const row = typeof id === "string" ? index.get("messages", [id]) : undefined;
    return row !== undefined && (isOpenMessageState(row.state) || recent(row.closed_at));
  };
  const outstanding = new Set(index.rows("wake_state").map((row) => row.outstanding));
  const sessions = new Set(index.rows("sessions").map((row) => row.seq));
  return ({ seq }) => {
    const { at, kind, payload } = store.eventAt(seq)!;
    if (kind === "msg.sent" || kind === "msg.closed") {
      return kept(payload.id);
    }
    if (kind === "msg.taken") {
      return recent(at) || (Array.isArray(payload.messages) && payload.messages.some(kept));
    }
    if (kind.startsWith("wake.")) {
      const wake = payloadText(payload, "wake");
      return outstanding.has(wake) || recent(index.get("wakes", [wake])?.at);
    }
    if (kind === "session.started") {
      return sessions.has(seq) || recent(at);
    }
    if (WORK.has(kind)) {
      const key = [payloadText(payload, "repository"), payloadText(payload, "id")];
      const row = index.get("work", key);
      return kind === "work.finished" || row?.state !== "finished" || recent(row.finished_at);
    }
    return true;
  };
}

interface PruneResult {
  readonly schema: 1;
  /** Events in the journal before and after the prune. */
  readonly events: { readonly before: number; readonly after: number };
  readonly head: { readonly seq: number; readonly hash: string };
}

/**
 * Remove what the store holds about the work items `refs`, each `APP:WORK_ID`, whose work files are
 * gone: their work events, and the closed messages that name no other work. Null when it holds
 * nothing about them.
 */
export async function storeForget(
  context: StoreServiceContext,
  refs: ReadonlySet<string>,
): Promise<PruneResult["events"] | null> {
  return withStore(context, (store) => {
    const about = (message: unknown) => {
      const row = typeof message === "string" ? store.index.get("messages", [message]) : undefined;
      if (row === undefined || isOpenMessageState(row.state)) {
        return false;
      }
      const links = JSON.parse(row.links as string) as { kind: string; ref: string }[];
      const named = [
        ...(row.item == null ? [] : [row.item as string]),
        ...links.filter(({ kind }) => kind === "work").map(({ ref }) => ref),
      ];
      return named.length > 0 && named.every((ref) => refs.has(ref));
    };
    const forgotten = ({ seq }: StoredEvent) => {
      const { kind, payload } = store.eventAt(seq)!;
      return WORK.has(kind)
        ? refs.has(`${payloadText(payload, "repository")}:${payloadText(payload, "id")}`)
        : (kind === "msg.sent" || kind === "msg.closed") && about(payload.id);
    };
    if (!store.events().some(forgotten)) {
      return null;
    }
    let before = 0;
    const { events } = store.rewrite((all) => {
      before = all.length;
      return all.filter((event) => !forgotten(event));
    });
    return { after: events, before };
  });
}

/** Prune the store under its writer lock; with `before`, an instant, only what ended before it. */
export async function storePrune(
  context: StoreServiceContext,
  before: string | null = null,
): Promise<PruneResult> {
  return withStore(context, (store) => {
    let recorded = 0;
    const { events, head } = store.rewrite((all) => {
      recorded = all.length;
      return all.filter(liveEvent(store, before));
    });
    return { events: { after: events, before: recorded }, head, schema: 1 };
  });
}
