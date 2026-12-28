// `store prune`: replace the journal with the events that still carry live state and, with a
// cutoff, those of the records that ended at or after it.
import { isOneOff, itemOf } from "../../core/address.ts";
import type { SessionRecord } from "../../registry/schema.ts";
import { registry, type StoreServiceContext, withStore } from "../context.ts";
import type { Store } from "../db.ts";
import { payloadText } from "../eventCodec.ts";
import { isOpenMessageState } from "../messages/states.ts";
import { WORK_KINDS } from "../projections/work.ts";
import type { RecordedEvent } from "../recorded.ts";

const WORK: ReadonlySet<string> = new Set(WORK_KINDS);

/**
 * Whether a recorded event still carries live state, judged by its view under current names. Open
 * messages keep their send and takes, an outstanding wake its events, a session its latest
 * session and an open work item its records. A finished work item keeps only its finish, which
 * closes it whatever its work file says. Closed messages, settled wakes and earlier sessions go.
 * Every other kind stays: questions number their IDs from the records they keep.
 *
 * With `before`, a record goes only when it ended before it: a message by its close, a finished
 * item by its finish, a wake by its attempt and an earlier session by its start. A later message read
 * stays, since it settles the wakes before it.
 *
 * The task and the item of the registered sessions ONE-OFFS stay, because they tell that a session is
 * finished.
 */
function liveEvent(
  store: Store,
  before: string | null,
  oneOffs: readonly SessionRecord[],
): (event: RecordedEvent) => boolean {
  const { index } = store;
  const names = new Set<unknown>(oneOffs.map(({ name }) => name));
  const items = new Set(oneOffs.map(({ address }) => itemOf(address)));
  const recent = (at: unknown) => before !== null && typeof at === "string" && at >= before;
  const kept = (id: unknown) => {
    const row = typeof id === "string" ? index.get("messages", [id]) : undefined;
    return (
      row !== undefined &&
      (isOpenMessageState(row.state) || names.has(row.session) || recent(row.closed_at))
    );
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
      return (
        kind === "work.finished" ||
        row?.state !== "finished" ||
        items.has(key.join(":")) ||
        recent(row.finished_at)
      );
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

/** Prune the store under its writer lock; with `before`, an instant, only what ended before it. */
export async function storePrune(
  context: StoreServiceContext,
  before: string | null = null,
): Promise<PruneResult> {
  return withStore(context, (store) => {
    const oneOffs = registry(context).sessions.filter(({ address }) => isOneOff(address));
    let recorded = 0;
    const { events, head } = store.rewrite((all) => {
      recorded = all.length;
      return all.filter(liveEvent(store, before, oneOffs));
    });
    return { events: { after: events, before: recorded }, head, schema: 1 };
  });
}
