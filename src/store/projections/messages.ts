// Messages, each session's outstanding wake and the wake attempts.
import { payloadJson as json, payloadText as text } from "../eventCodec.ts";
import { isOpenMessageState } from "../messages/states.ts";
import { type ProjectionIndex, updateRow } from "../projectionIndex.ts";
import { MANUAL_LIST_REQUIRED, RENAME_KIND } from "../recorded.ts";
import { ensure, type Projection, type StoredEvent } from "../types.ts";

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
    from_address: text(p, "from"),
    // A session of another workspace: its role, name and root, beside the reserved sender.
    from_root: text(p, "fromRoot"),
    from_sender: text(p, "fromAddress"),
    from_session: text(p, "bySession") ?? text(p, "fromSession"),
    fyi: p.fyi === true ? 1 : 0,
    id,
    item: text(p, "item"),
    links: json(p, "links"),
    sent_seq: event.seq,
    session: text(p, "session"),
    state: "sent",
    taken_at: null,
    taken_by: null,
    taken_seq: null,
    to_address: to,
  });
}

/** The session read its messages or left: no wake to it is outstanding. */
function settleWake(index: ProjectionIndex, address: string, session: string): void {
  index.remove("wake_state", [address, session]);
}

function taken(index: ProjectionIndex, event: StoredEvent): void {
  const address = text(event.payload, "address")!;
  const session = text(event.payload, "session")!;
  for (const id of (event.payload.messages as readonly string[] | undefined) ?? []) {
    const row = index.get("messages", [id]);
    // The one-off session that has an item reads its messages at an address of its own.
    if ((row?.to_address === address || row?.item != null) && isOpenMessageState(row.state)) {
      updateRow(index, "messages", [id], {
        state: "taken",
        taken_at: event.at,
        taken_by: session,
        taken_seq: event.seq,
      });
    }
  }
  settleWake(index, address, session);
  // The read's key names the epoch: `store prune` keeps keys and renumbers sequence numbers.
  index.put("wake_failures", [address], { address, count: 0, read_key: event.key, wakes: "[]" });
}

/**
 * A rename removes the wake files of the sessions it renames, so it settles their wakes: the next
 * message wakes each under its new name. Earlier events read under the latest names, so a session
 * matches either name of the step.
 */
function renamed(index: ProjectionIndex, event: StoredEvent): void {
  const steps = (event.payload.sessions ?? []) as { from: string; to: string }[];
  const names = new Set(steps.flatMap(({ from, to }) => [from, to]));
  for (const row of index.rows("wake_state")) {
    if (names.has(row.session as string)) {
      index.remove("wake_state", [row.address!, row.session!]);
    }
  }
}

/**
 * A session left its role: messages sent to it alone close, and what it had taken returns to
 * `sent`.
 */
function left(index: ProjectionIndex, event: StoredEvent): void {
  const address = text(event.payload, "address")!;
  const session = text(event.payload, "session")!;
  for (const row of index.rows("messages")) {
    if (!isOpenMessageState(row.state)) {
      continue;
    }
    const id = row.id as string;
    if (row.session === session) {
      updateRow(index, "messages", [id], { closed_at: event.at, state: "closed" });
    } else if (row.taken_by === session) {
      updateRow(index, "messages", [id], { state: "sent", taken_at: null, taken_by: null });
    }
  }
  settleWake(index, address, session);
}

const RECENT_FAILURES = 20;

/**
 * Guard reasons the recipient's own state explains: its pending question, no running session and
 * a workspace wake pause. These wakes are expected to wait, so they never count.
 */
export const EXPECTED_GUARDS: ReadonlySet<string | null> = new Set([
  MANUAL_LIST_REQUIRED,
  "recipient-question-pending",
  "session-not-running",
  "workspace-wake-paused",
]);

/** Count a failed wake, or one refused for an unexpected reason, toward the role's streak. */
function wakeFailed(
  index: ProjectionIndex,
  address: string,
  wake: string,
  reason?: string | null,
): void {
  if (reason !== undefined && EXPECTED_GUARDS.has(reason)) {
    return;
  }
  const row = index.get("wake_failures", [address]);
  const wakes = JSON.parse((row?.wakes as string | undefined) ?? "[]") as string[];
  index.put("wake_failures", [address], {
    address,
    count: Number(row?.count ?? 0) + 1,
    read_key: row?.read_key ?? null,
    wakes: JSON.stringify([...wakes, wake].slice(-RECENT_FAILURES)),
  });
}

function closed(index: ProjectionIndex, event: StoredEvent): void {
  updateRow(index, "messages", [text(event.payload, "id")!], {
    closed_at: event.at,
    state: "closed",
  });
}

function wakeAttempt(index: ProjectionIndex, event: StoredEvent): void {
  const p = event.payload;
  const id = text(p, "wake")!;
  const address = text(p, "address")!;
  const refused = event.kind === "wake.refused";
  ensure(index.get("wakes", [id]) === undefined, "wake-id-conflict");
  index.put("wakes", [id], {
    address,
    at: event.at,
    completed_at: refused ? event.at : null,
    conversation: refused ? null : text(p, "conversation"),
    count: Number(p.count),
    detail: refused ? text(p, "reason") : null,
    harness: text(p, "harness"),
    id,
    outcome: refused ? "refused" : null,
    seq: event.seq,
    session: refused ? null : text(p, "session"),
  });
  if (refused) {
    wakeFailed(index, address, id, text(p, "reason"));
  } else {
    const session = text(p, "session")!;
    index.put("wake_state", [address, session], { address, outstanding: id, session });
  }
}

function wakeCompleted(index: ProjectionIndex, event: StoredEvent): void {
  const p = event.payload;
  const id = text(p, "wake")!;
  const row = index.get("wakes", [id]);
  updateRow(index, "wakes", [id], {
    completed_at: event.at,
    detail: text(p, "detail"),
    outcome: text(p, "outcome"),
  });
  // A refused or failed wake leaves nothing outstanding, so the next stored message retries
  // one wake. Accepted and ambiguous wakes coalesce later sends until the session reads.
  if (p.outcome === "refused" || p.outcome === "failed") {
    const address = text(p, "address")!;
    const key = [address, (row?.session as string | null | undefined) ?? null];
    if (index.get("wake_state", key)?.outstanding === id) {
      index.remove("wake_state", key);
    }
    wakeFailed(index, address, id, p.outcome === "refused" ? text(p, "detail") : undefined);
  }
}

export const MESSAGES_PROJECTION: Projection = {
  apply: {
    [RENAME_KIND]: renamed,
    "msg.closed": closed,
    "msg.sent": sent,
    "msg.taken": taken,
    "session.left": left,
    "wake.claimed": wakeAttempt,
    "wake.completed": wakeCompleted,
    "wake.refused": wakeAttempt,
  },
};
