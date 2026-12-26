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

/** The latest wake that a message was sent or coalesced with. */
function latestLink(store: Reader, id: string): ProjectionRow | undefined {
  let found: ProjectionRow | undefined;
  for (const row of store.index.rows("message_wakes")) {
    if (row.message_id !== id) {
      continue;
    }
    if (found === undefined || Number(row.seq) > Number(found.seq)) {
      found = row;
    }
  }
  return found;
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

/**
 * A session whose latest wake was refused because its wake server runs code no longer installed.
 */
export interface StaleServer {
  readonly session: string;
  readonly address: string;
  readonly wake: string;
  readonly at: string;
}

export function staleServers(store: Reader): StaleServer[] {
  const latest = new Map<string, ProjectionRow>();
  for (const row of store.index.rows("wakes")) {
    const session = row.session as string | null;
    if (session != null && Number(row.seq) > Number(latest.get(session)?.seq ?? 0)) {
      latest.set(session, row);
    }
  }
  return [...latest.values()]
    .filter(({ detail, outcome }) => outcome === "refused" && detail === "wake-server-stale")
    .map((row) => ({
      address: row.address as string,
      at: String(row.completed_at ?? row.at),
      session: row.session as string,
      wake: row.id as string,
    }))
    .sort((left, right) => left.session.localeCompare(right.session));
}

export function unreadMessages(store: Reader, address: string | null): UnreadMessage[] {
  const unread = waitingRows(store, address, ["sent"]);
  const ids = new Set(unread.map(({ id }) => id));
  const latest = new Map<string, ProjectionRow>();
  for (const row of store.index.rows("message_wakes")) {
    const id = row.message_id as string;
    if (ids.has(id) && Number(row.seq) > Number(latest.get(id)?.seq ?? 0)) {
      latest.set(id, row);
    }
  }
  return unread.map((row) => ({
    ...senderOf(row),
    id: row.id as string,
    session: (row.session as string | null) ?? null,
    to: row.to_address as string,
    wake: evidence(withAttempt(store, latest.get(row.id as string))),
  }));
}
