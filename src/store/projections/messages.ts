// Messages, the per-role wake state and the wake attempts.
import { isCanonicalUuid } from "../../core/ids.ts";
import { payloadJson as json, payloadText as text } from "../eventCodec.ts";
import { isOpenMessageState } from "../messages/states.ts";
import type { ProjectionIndex, ProjectionRow } from "../projectionIndex.ts";
import { ensure, type Projection, type StoredEvent } from "../types.ts";

function setPending(index: ProjectionIndex, role: string): void {
  const current = index.get("wake_state", [role]);
  index.put("wake_state", [role], { outstanding: current?.outstanding ?? null, pending: 1, role });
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
    delivered_at: null,
    evidence: "[]",
    from_role: text(p, "from"),
    id,
    intent: text(p, "intent"),
    links: json(p, "links"),
    sent_seq: event.seq,
    state: "sent",
    superseded_by: null,
    to_role: to,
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

function collect(index: ProjectionIndex, event: StoredEvent, id: string, role: string): void {
  const row = index.get("messages", [id]);
  if (row?.to_role === role && isOpenMessageState(row.state)) {
    updateMessage(index, event, id, row, {
      collected_seq: event.seq,
      delivered_at: row.state === "sent" ? event.at : (row.delivered_at ?? event.at),
      state: "delivered",
    });
  }
}

function inboxRead(index: ProjectionIndex, event: StoredEvent): void {
  const role = text(event.payload, "role")!;
  for (const id of (event.payload.delivered as readonly string[] | undefined) ?? []) {
    collect(index, event, id, role);
  }
  index.put("wake_state", [role], { outstanding: null, pending: 0, role });
  index.put("wake_failures", [role], { count: 0, read_seq: event.seq, role, wakes: "[]" });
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

/** Count a failed wake, or one guarded for an unexpected reason, toward the role's streak. */
function wakeFailed(
  index: ProjectionIndex,
  role: string,
  wake: string,
  reason?: string | null,
): void {
  if (reason !== undefined && EXPECTED_GUARDS.has(reason)) {
    return;
  }
  const row = index.get("wake_failures", [role]);
  const wakes = JSON.parse((row?.wakes as string | undefined) ?? "[]") as string[];
  index.put("wake_failures", [role], {
    count: Number(row?.count ?? 0) + 1,
    read_seq: row?.read_seq ?? 0,
    role,
    wakes: JSON.stringify([...wakes, wake].slice(-RECENT_FAILURES)),
  });
}

function collected(index: ProjectionIndex, event: StoredEvent): void {
  const id = text(event.payload, "id");
  const role = text(event.payload, "role");
  const native = event.key === `msg.collected:${id}` && isCanonicalUuid(event.actor.nativeId);
  const local = event.key === `msg.collected-local:${id}` && event.actor.nativeId === null;
  if (
    id === null ||
    role === null ||
    (!native && !local) ||
    event.actor.role !== role ||
    event.actor.worker !== undefined
  ) {
    return;
  }
  collect(index, event, id, role);
  if (!index.rows("messages").some((row) => row.to_role === role && row.state === "sent")) {
    index.put("wake_state", [role], { outstanding: null, pending: 0, role });
  }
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
    delivered_at: row.delivered_at ?? event.at,
    evidence: json(p, "evidence"),
    state: text(p, "state"),
    superseded_by: text(p, "supersededBy"),
    ...(p.transfer === undefined ? {} : { transfer: json(p, "transfer") }),
    work: text(p, "work"),
  });
}

function wakeAttempt(index: ProjectionIndex, event: StoredEvent): void {
  const p = event.payload;
  const id = text(p, "wake")!;
  const role = text(p, "role")!;
  const guarded = event.kind === "wake.guarded";
  ensure(index.get("wakes", [id]) === undefined, "wake-id-conflict");
  index.put("wakes", [id], {
    at: event.at,
    completed_at: guarded ? event.at : null,
    conversation: guarded ? null : text(p, "conversation"),
    count: Number(p.count),
    detail: guarded ? text(p, "reason") : null,
    harness: text(p, "harness"),
    id,
    outcome: guarded ? "guarded" : null,
    role,
    seq: event.seq,
    session: guarded ? null : text(p, "session"),
  });
  if (guarded) {
    wakeFailed(index, role, id, text(p, "reason"));
  } else {
    const row = index.get("wake_state", [role]);
    index.put("wake_state", [role], { outstanding: id, pending: row?.pending ?? 1, role });
  }
}

function clearWake(index: ProjectionIndex, role: string, expected?: string | null): void {
  const row = index.get("wake_state", [role]);
  if (row !== undefined && (expected === undefined || row.outstanding === expected)) {
    index.put("wake_state", [role], { ...row, outstanding: null });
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
  // A guarded or failed wake leaves nothing outstanding, so the next stored original retries
  // one wake. Accepted and ambiguous wakes coalesce later sends until the recipient pulls.
  if (p.outcome === "guarded" || p.outcome === "failed") {
    const role = text(p, "role")!;
    clearWake(index, role, id);
    wakeFailed(index, role, id, p.outcome === "guarded" ? text(p, "detail") : undefined);
  }
}

export const MESSAGES_PROJECTION: Projection = {
  apply: {
    "inbox.read": inboxRead,
    "msg.closed": closed,
    "msg.collected": collected,
    "msg.sent": sent,
    "wake.claimed": wakeAttempt,
    "wake.completed": wakeCompleted,
    "wake.guarded": wakeAttempt,
  },
  tables: ["messages", "wake_failures", "wake_state", "wakes"],
};
