// Messages, the per-crew wake state and the wake attempts.
import { payloadJson as json, payloadText as text } from "../eventCodec.ts";
import { isOpenMessageState } from "../messages/states.ts";
import type { ProjectionIndex, ProjectionRow } from "../projectionIndex.ts";
import { ensure, type Projection, type StoredEvent } from "../types.ts";

function setPending(index: ProjectionIndex, crew: string): void {
  const current = index.get("wake_state", [crew]);
  index.put("wake_state", [crew], { crew, outstanding: current?.outstanding ?? null, pending: 1 });
}

function sent(index: ProjectionIndex, event: StoredEvent): void {
  const p = event.payload;
  const id = text(p, "id")!;
  const to = text(p, "to")!;
  ensure(index.get("messages", [id]) === undefined, "message-id-conflict");
  index.put("messages", [id], {
    body: text(p, "body") ?? "",
    body_sha256: text(p, "bodySha256"),
    closed_at: null,
    created_at: text(p, "createdAt"),
    evidence: "[]",
    from_crew: text(p, "from"),
    id,
    item: text(p, "item"),
    links: json(p, "links"),
    recipients: p.broadcast === undefined ? null : json(p, "broadcast"),
    sent_seq: event.seq,
    session: text(p, "session"),
    state: "sent",
    superseded_by: null,
    taken_at: null,
    taken_by: null,
    taken_seq: null,
    to_crew: to,
    updated_at: event.at,
    updated_seq: event.seq,
    work: null,
  });
  setPending(index, to);
}

function updateMessage(
  index: ProjectionIndex,
  event: StoredEvent,
  id: string,
  current: ProjectionRow,
  changes: ProjectionRow,
): void {
  index.put("messages", [id], {
    ...current,
    ...changes,
    updated_at: event.at,
    updated_seq: event.seq,
  });
}

/** A broadcast without `session` among its recipients, closed once none is left. */
function withoutRecipient(event: StoredEvent, row: ProjectionRow, session: string): ProjectionRow {
  const recipients = (JSON.parse(row.recipients as string) as string[]).filter(
    (name) => name !== session,
  );
  return {
    recipients: JSON.stringify(recipients),
    ...(recipients.length === 0 ? { closed_at: event.at, state: "closed" } : {}),
  };
}

/** Clear the crew's pending flag once nothing waits, and a wake that went to `session`. */
function settleWake(index: ProjectionIndex, crew: string, session: string | null): void {
  const row = index.get("wake_state", [crew]);
  const outstanding = (row?.outstanding as string | null | undefined) ?? null;
  const woken = outstanding !== null && index.get("wakes", [outstanding])?.session === session;
  const waiting = index.rows("messages").some((m) => m.to_crew === crew && m.state === "sent");
  index.put("wake_state", [crew], {
    crew,
    outstanding: woken ? null : outstanding,
    pending: waiting ? 1 : 0,
  });
}

function taken(index: ProjectionIndex, event: StoredEvent): void {
  const crew = text(event.payload, "crew")!;
  const session = text(event.payload, "session")!;
  for (const id of (event.payload.messages as readonly string[] | undefined) ?? []) {
    const row = index.get("messages", [id]);
    if (row?.to_crew === crew && isOpenMessageState(row.state)) {
      updateMessage(index, event, id, row, {
        taken_seq: event.seq,
        ...(row.recipients == null
          ? { state: "taken", taken_at: event.at, taken_by: session }
          : withoutRecipient(event, row, session)),
      });
    }
  }
  settleWake(index, crew, session);
  index.put("wake_failures", [crew], { count: 0, crew, read_seq: event.seq, wakes: "[]" });
}

/**
 * A session left its crew: messages sent to it alone close, it leaves each broadcast, and what it
 * had taken returns to `sent`.
 */
function left(index: ProjectionIndex, event: StoredEvent): void {
  const crew = text(event.payload, "crew")!;
  const session = text(event.payload, "session")!;
  for (const row of index.rows("messages")) {
    if (row.to_crew !== crew || !isOpenMessageState(row.state)) {
      continue;
    }
    const id = row.id as string;
    if (row.session === session) {
      updateMessage(index, event, id, row, { closed_at: event.at, state: "closed" });
    } else if (row.recipients != null) {
      updateMessage(index, event, id, row, withoutRecipient(event, row, session));
    } else if (row.taken_by === session) {
      updateMessage(index, event, id, row, { state: "sent", taken_at: null, taken_by: null });
    }
  }
  settleWake(index, crew, session);
}

/** A message sent to one session alone returns to `sent` after that session's conversation changed. */
function returned(index: ProjectionIndex, event: StoredEvent): void {
  const id = text(event.payload, "message")!;
  const row = index.get("messages", [id]);
  if (row !== undefined) {
    updateMessage(index, event, id, row, {
      closed_at: null,
      evidence: "[]",
      state: "sent",
      superseded_by: null,
      taken_at: null,
      taken_by: null,
      work: null,
    });
    setPending(index, row.to_crew as string);
  }
}

const RECENT_FAILURES = 20;

/**
 * Guard reasons the recipient's own state explains: its pending question, a hold on it or its
 * app, no running session and a workspace wake pause. These wakes are expected to wait, so they
 * never count.
 */
const EXPECTED_GUARDS: ReadonlySet<string | null> = new Set([
  "manual-inbox-required",
  "recipient-hold-active",
  "recipient-question-pending",
  "session-not-running",
  "workspace-wake-paused",
]);

/** Count a failed wake, or one refused for an unexpected reason, toward the crew's streak. */
function wakeFailed(
  index: ProjectionIndex,
  crew: string,
  wake: string,
  reason?: string | null,
): void {
  if (reason !== undefined && EXPECTED_GUARDS.has(reason)) {
    return;
  }
  const row = index.get("wake_failures", [crew]);
  const wakes = JSON.parse((row?.wakes as string | undefined) ?? "[]") as string[];
  index.put("wake_failures", [crew], {
    count: Number(row?.count ?? 0) + 1,
    crew,
    read_seq: row?.read_seq ?? 0,
    wakes: JSON.stringify([...wakes, wake].slice(-RECENT_FAILURES)),
  });
}

function closed(index: ProjectionIndex, event: StoredEvent): void {
  const p = event.payload;
  const id = text(p, "id")!;
  const row = index.get("messages", [id]);
  if (row === undefined) {
    return;
  }
  updateMessage(index, event, id, row, {
    closed_at: event.at,
    evidence: json(p, "evidence"),
    state: "closed",
    superseded_by: text(p, "supersededBy"),
    ...(p.transfer === undefined ? {} : { transfer: json(p, "transfer") }),
    work: text(p, "work"),
  });
}

function wakeAttempt(index: ProjectionIndex, event: StoredEvent): void {
  const p = event.payload;
  const id = text(p, "wake")!;
  const crew = text(p, "crew")!;
  const refused = event.kind === "wake.refused";
  ensure(index.get("wakes", [id]) === undefined, "wake-id-conflict");
  index.put("wakes", [id], {
    at: event.at,
    completed_at: refused ? event.at : null,
    conversation: refused ? null : text(p, "conversation"),
    count: Number(p.count),
    crew,
    detail: refused ? text(p, "reason") : null,
    harness: text(p, "harness"),
    id,
    outcome: refused ? "refused" : null,
    seq: event.seq,
    session: refused ? null : text(p, "session"),
  });
  if (refused) {
    wakeFailed(index, crew, id, text(p, "reason"));
  } else {
    const row = index.get("wake_state", [crew]);
    index.put("wake_state", [crew], { crew, outstanding: id, pending: row?.pending ?? 1 });
  }
}

function clearWake(index: ProjectionIndex, crew: string, expected?: string | null): void {
  const row = index.get("wake_state", [crew]);
  if (row !== undefined && (expected === undefined || row.outstanding === expected)) {
    index.put("wake_state", [crew], { ...row, outstanding: null });
  }
}

function wakeCompleted(index: ProjectionIndex, event: StoredEvent): void {
  const p = event.payload;
  const id = text(p, "wake")!;
  const row = index.get("wakes", [id]);
  if (row !== undefined) {
    index.put("wakes", [id], {
      ...row,
      completed_at: event.at,
      detail: text(p, "detail"),
      outcome: text(p, "outcome"),
    });
  }
  // A refused or failed wake leaves nothing outstanding, so the next stored message retries
  // one wake. Accepted and ambiguous wakes coalesce later sends until the recipient pulls.
  if (p.outcome === "refused" || p.outcome === "failed") {
    const crew = text(p, "crew")!;
    clearWake(index, crew, id);
    wakeFailed(index, crew, id, p.outcome === "refused" ? text(p, "detail") : undefined);
  }
}

export const MESSAGES_PROJECTION: Projection = {
  apply: {
    "msg.closed": closed,
    "msg.returned": returned,
    "msg.sent": sent,
    "msg.taken": taken,
    "session.left": left,
    "wake.claimed": wakeAttempt,
    "wake.completed": wakeCompleted,
    "wake.refused": wakeAttempt,
  },
  tables: ["messages", "wake_failures", "wake_state", "wakes"],
};
