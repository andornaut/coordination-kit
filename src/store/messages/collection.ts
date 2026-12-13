import { isCanonicalUuid } from "../../core/ids.ts";
import type { Store } from "../db.ts";
import { sha256 } from "../eventCodec.ts";
import type { ProjectionRow } from "../projectionIndex.ts";
import { ensure, type StoredEvent } from "../types.ts";

/** Resolve the exact collection referenced by the live projection, for either receipt key. */
export function collectionEvent(
  store: Store,
  row: ProjectionRow,
  role: string,
): StoredEvent | undefined {
  const event = store.eventAt(Number(row.collected_seq));
  if (
    event?.actor.role === role &&
    event.seq > Number(row.sent_seq) &&
    event.payload.role === role &&
    ((event.kind === "inbox.read" &&
      Array.isArray(event.payload.delivered) &&
      event.payload.delivered.includes(row.id)) ||
      (event.kind === "msg.collected" &&
        (event.key === `msg.collected:${row.id!}` ||
          event.key === `msg.collected-local:${row.id!}`) &&
        event.payload.id === row.id))
  ) {
    return event;
  }
  return undefined;
}

export function collectedMessage(store: Store, role: string, id: string) {
  ensure(isCanonicalUuid(id), "invalid-id");
  const row = store.index.get("messages", [id]);
  ensure(row !== undefined, "missing");
  ensure(row.to_role === role, "not-recipient");
  ensure(
    row.state === "delivered" || row.state === "retained" || row.state === "sent",
    "already-closed",
  );
  ensure(collectionEvent(store, row, role), "message-collect-required");
  ensure(
    typeof row.body === "string" && row.body_sha256 === sha256(row.body),
    "message-body-mismatch",
  );
  return { bodySha256: row.body_sha256, id };
}
