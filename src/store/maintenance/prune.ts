// `store prune`: replace the journal with the events that still carry live state.
import { type StoreServiceContext, withStore } from "../context.ts";
import type { Store } from "../db.ts";
import { payloadText } from "../eventCodec.ts";
import { codexReceiptDirectory, sweepCodexReceipts } from "../messages/codexReceipts.ts";
import { isOpenMessageState } from "../messages/states.ts";
import { WORK_KINDS } from "../projections/work.ts";
import type { StoredEvent } from "../types.ts";

const WORK: ReadonlySet<string> = new Set(WORK_KINDS);

/**
 * Whether a recorded event still carries live state, judged by its view under current names. Open
 * messages keep their original and collection, an outstanding wake its events, a role its latest
 * session and an open work item its records. A finished work item keeps only its finish, which
 * closes it whatever its work file says. Closed messages, settled wakes and earlier sessions go.
 * Every other kind stays: questions, decisions, holds and handoffs number their IDs from the
 * records they keep.
 */
export function liveEvent(store: Store): (event: StoredEvent) => boolean {
  const { index } = store;
  const open = (id: unknown) =>
    typeof id === "string" && isOpenMessageState(index.get("messages", [id])?.state);
  const outstanding = new Set(index.rows("wake_state").map((row) => row.outstanding));
  const sessions = new Set(index.rows("sessions").map((row) => row.seq));
  return ({ seq }) => {
    const { kind, payload } = store.eventAt(seq)!;
    if (kind === "msg.sent" || kind === "msg.collected") {
      return open(payload.id);
    }
    if (kind === "inbox.read") {
      return Array.isArray(payload.delivered) && payload.delivered.some(open);
    }
    if (kind === "msg.closed") {
      return false;
    }
    if (kind.startsWith("wake.")) {
      return outstanding.has(payloadText(payload, "wake"));
    }
    if (kind === "session.started") {
      return sessions.has(seq);
    }
    if (WORK.has(kind)) {
      const key = [payloadText(payload, "repository"), payloadText(payload, "id")];
      return kind === "work.finished" || index.get("work", key)?.state !== "finished";
    }
    return true;
  };
}

export interface PruneResult {
  readonly schema: 1;
  /** Events in the journal before and after the prune. */
  readonly events: { readonly before: number; readonly after: number };
  readonly head: { readonly seq: number; readonly hash: string };
  /** Codex wake receipts and locks removed because their completion is stored. */
  readonly wakeReceipts: {
    readonly receipts: number;
    readonly locks: number;
    readonly kept: number;
  };
}

/** Prune the store under its writer lock, removing redundant Codex wake receipts first. */
export async function storePrune(context: StoreServiceContext): Promise<PruneResult> {
  return withStore(context, (store) => {
    let before = 0;
    let wakeReceipts: PruneResult["wakeReceipts"] = { kept: 0, locks: 0, receipts: 0 };
    const { events, head } = store.rewrite((recorded) => {
      before = recorded.length;
      wakeReceipts = sweepCodexReceipts(
        (key) => store.event(key),
        codexReceiptDirectory(context.layout),
        true,
      );
      return recorded.filter(liveEvent(store));
    });
    return { events: { after: events, before }, head, schema: 1, wakeReceipts };
  });
}
