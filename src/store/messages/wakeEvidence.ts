import type { Store } from "../db.ts";
import type { ProjectionRow } from "../projectionIndex.ts";
import { safeWakeReason } from "../projections/messageWake.ts";
import type { MessageWakeView, UnreadMessage } from "../types.ts";
import { senderOf, waitingRows } from "./messages.ts";

type Reader = Pick<Store, "index">;

interface WakeRow {
  readonly wake_id: string;
  readonly coalesced: number;
  readonly outcome: string | null;
  readonly detail: string | null;
}

function withAttempt(store: Reader, link: ProjectionRow | undefined): WakeRow | undefined {
  if (link === undefined) {
    return undefined;
  }
  const wake = link.wake_id as string;
  const attempt = store.index.get("wakes", [wake]);
  return {
    coalesced: Number(link.coalesced),
    detail: (attempt?.detail as string | null) ?? null,
    outcome: (attempt?.outcome as string | null) ?? null,
    wake_id: wake,
  };
}

/** The latest message-wake link of each selected message, with the first row winning a tie. */
function latestLinks(
  store: Reader,
  ids: ReadonlySet<ProjectionRow["message_id"] | undefined>,
): Map<string, ProjectionRow> {
  const latest = new Map<string, ProjectionRow>();
  for (const row of store.index.rows("message_wakes")) {
    const id = row.message_id as string;
    const found = latest.get(id);
    if (ids.has(id) && (found === undefined || Number(row.seq) > Number(found.seq))) {
      latest.set(id, row);
    }
  }
  return latest;
}

/** The latest wake that a message was sent or coalesced with. */
function latestLink(store: Reader, id: string): ProjectionRow | undefined {
  return latestLinks(store, new Set([id])).get(id);
}

function evidence(row?: WakeRow): MessageWakeView {
  const wake = row?.wake_id ?? null;
  const storedOutcome = row?.outcome;
  const outcome =
    row?.coalesced === 1
      ? "coalesced"
      : storedOutcome === "accepted" ||
          storedOutcome === "refused" ||
          storedOutcome === "failed" ||
          storedOutcome === "ambiguous"
        ? storedOutcome
        : "unknown";
  const reason =
    outcome === "accepted"
      ? null
      : outcome === "unknown"
        ? wake === null
          ? "exact-wake-evidence-unavailable"
          : "wake-outcome-unrecorded"
        : outcome === "coalesced"
          ? "prior-wake-outstanding"
          : safeWakeReason(row?.detail, `wake-${outcome}`);
  return { outcome, reason, wake };
}

/** Reads never upgrade the store or infer historical membership from recipient and time. */
export function messageWake(store: Reader, id: string): MessageWakeView {
  return evidence(withAttempt(store, latestLink(store, id)));
}

export function unreadMessages(store: Reader, address: string | null): UnreadMessage[] {
  const unread = waitingRows(store, address, ["sent"]);
  const ids = new Set(unread.map(({ id }) => id));
  const latest = latestLinks(store, ids);
  return unread.map((row) => ({
    ...senderOf(row),
    id: row.id as string,
    session: (row.session as string | null) ?? null,
    to: row.to_address as string,
    wake: evidence(withAttempt(store, latest.get(row.id as string))),
  }));
}
