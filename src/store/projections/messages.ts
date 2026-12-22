// Messages, each session's outstanding wake and the wake attempts.
import { payloadJson as json, payloadText as text } from "../eventCodec.ts";
import { isOpenMessageState } from "../messages/states.ts";
import type { ProjectionIndex, ProjectionRow } from "../projectionIndex.ts";
import { RENAME_KIND } from "../renames.ts";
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
    evidence: "[]",
    from_crew: text(p, "from"),
    // A session of another workspace: its crew and root, beside the reserved sender.
    from_root: text(p, "fromRoot"),
    from_sender: text(p, "fromCrew"),
    fyi: p.fyi === true ? 1 : 0,
    id,
    item: text(p, "item"),
    links: json(p, "links"),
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

/** The session read its inbox or left: no wake to it is outstanding. */
function settleWake(index: ProjectionIndex, crew: string, session: string): void {
  index.remove("wake_state", [crew, session]);
}

function taken(index: ProjectionIndex, event: StoredEvent): void {
  const crew = text(event.payload, "crew")!;
  const session = text(event.payload, "session")!;
  for (const id of (event.payload.messages as readonly string[] | undefined) ?? []) {
    const row = index.get("messages", [id]);
    if (row?.to_crew === crew && isOpenMessageState(row.state)) {
      updateMessage(index, event, id, row, {
        state: "taken",
        taken_at: event.at,
        taken_by: session,
        taken_seq: event.seq,
      });
    }
  }
  settleWake(index, crew, session);
  index.put("wake_failures", [crew], { count: 0, crew, read_seq: event.seq, wakes: "[]" });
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
      index.remove("wake_state", [row.crew!, row.session!]);
    }
  }
}

/**
 * A session left its crew: messages sent to it alone close, and what it had taken returns to
 * `sent`.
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
    } else if (row.taken_by === session) {
      updateMessage(index, event, id, row, { state: "sent", taken_at: null, taken_by: null });
    }
  }
  settleWake(index, crew, session);
}

const RECENT_FAILURES = 20;

/**
 * Guard reasons the recipient's own state explains: its pending question, no running session and
 * a workspace wake pause. These wakes are expected to wait, so they never count. Older journals
 * also record `recipient-hold-active`, from holds.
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
    const session = text(p, "session")!;
    index.put("wake_state", [crew, session], { crew, outstanding: id, session });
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
  // one wake. Accepted and ambiguous wakes coalesce later sends until the session reads.
  if (p.outcome === "refused" || p.outcome === "failed") {
    const crew = text(p, "crew")!;
    const key = [crew, (row?.session as string | null | undefined) ?? null];
    if (index.get("wake_state", key)?.outstanding === id) {
      index.remove("wake_state", key);
    }
    wakeFailed(index, crew, id, p.outcome === "refused" ? text(p, "detail") : undefined);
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
  tables: ["messages", "wake_failures", "wake_state", "wakes"],
};
