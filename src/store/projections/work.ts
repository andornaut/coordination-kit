// Work records, with the session each item is assigned to and the sessions that had it before.
import { payloadText as text } from "../eventCodec.ts";
import type { Cell, ProjectionIndex, ProjectionRow } from "../projectionIndex.ts";
import type { JsonObject, Projection, StoredEvent } from "../types.ts";

export const WORK_KINDS = [
  "work.started",
  "work.taken",
  "work.dropped",
  "work.blocked",
  "work.unblocked",
  "work.reviewed",
  // Recorded up to version 34; `work history` still prints it.
  "work.ready",
  "work.finished",
] as const;

/**
 * Apply `changes` to the item the event's payload names, or the one `key` names, at the event, and
 * derive its state.
 */
function touch(
  index: ProjectionIndex,
  event: StoredEvent,
  changes: ProjectionRow = {},
  key: readonly Cell[] = [text(event.payload, "repository"), text(event.payload, "id")],
): void {
  const [repository = null, id = null] = key;
  const row: ProjectionRow = {
    assignee: null,
    assignee_conversation: null,
    assignee_harness: null,
    block: null,
    finished_at: null,
    id,
    owner: null,
    parent_id: null,
    parent_repository: null,
    previous: "[]",
    repository,
    review: null,
    started_at: null,
    taken_at: null,
    taken_from: null,
    taken_seq: null,
    ...index.get("work", key),
    ...changes,
    updated_at: event.at,
  };
  const state =
    row.finished_at != null
      ? "finished"
      : row.block != null
        ? "blocked"
        : row.started_at != null
          ? "started"
          : "recorded";
  index.put("work", key, { ...row, state });
}

function parentOf(payload: JsonObject): { repository: string | null; id: string | null } {
  const parent = payload.parent;
  if (parent === null || typeof parent !== "object" || Array.isArray(parent)) {
    return { id: null, repository: null };
  }
  const value = parent as JsonObject;
  return { id: text(value, "id"), repository: text(value, "repository") };
}

const started = (index: ProjectionIndex, event: StoredEvent): void => {
  const parent = parentOf(event.payload);
  touch(index, event, {
    owner: text(event.payload, "owner"),
    parent_id: parent.id,
    parent_repository: parent.repository,
    started_at: event.at,
  });
};

const blocked = (index: ProjectionIndex, event: StoredEvent): void => {
  touch(index, event, {
    block: JSON.stringify({
      at: event.at,
      owner: text(event.payload, "blockOwner"),
      reason: text(event.payload, "reason"),
    }),
  });
};

const finished = (index: ProjectionIndex, event: StoredEvent): void => {
  const owner = text(event.payload, "owner");
  touch(index, event, { block: null, finished_at: event.at, ...(owner === null ? {} : { owner }) });
};

/** The assignee's fields with the assignee moved to `previous`, dropped at the event. */
function released(row: ProjectionRow, event: StoredEvent): ProjectionRow {
  const previous = JSON.parse(row.previous as string) as unknown[];
  previous.push({
    conversation: row.assignee_conversation,
    droppedAt: event.at,
    harness: row.assignee_harness,
    session: row.assignee,
    takenAt: row.taken_at,
  });
  return {
    assignee: null,
    assignee_conversation: null,
    assignee_harness: null,
    previous: JSON.stringify(previous),
    taken_at: null,
    taken_from: null,
    taken_seq: null,
  };
}

/**
 * The item goes to the session in the payload. A session that had it is displaced: `taken_from`
 * names it, and `taken_seq` is the take, until the item changes hands again.
 */
const taken = (index: ProjectionIndex, event: StoredEvent): void => {
  const row = index.get("work", [text(event.payload, "repository"), text(event.payload, "id")]);
  const holder = (row?.assignee as string | null | undefined) ?? null;
  touch(index, event, {
    ...(holder === null ? {} : released(row!, event)),
    assignee: text(event.payload, "session"),
    assignee_conversation: text(event.payload, "conversation"),
    assignee_harness: text(event.payload, "harness"),
    taken_at: event.at,
    taken_from: holder,
    taken_seq: event.seq,
  });
};

const dropped = (index: ProjectionIndex, event: StoredEvent): void => {
  const row = index.get("work", [text(event.payload, "repository"), text(event.payload, "id")]);
  if (row?.assignee != null) {
    touch(index, event, released(row, event));
  }
};

/** A session left its role: each item assigned to it is free. */
const left = (index: ProjectionIndex, event: StoredEvent): void => {
  const session = text(event.payload, "session");
  for (const row of index.rows("work").filter(({ assignee }) => assignee === session)) {
    touch(index, event, released(row, event), [row.repository!, row.id!]);
  }
};

export const WORK_PROJECTION: Projection = {
  apply: {
    "session.left": left,
    "work.blocked": blocked,
    "work.dropped": dropped,
    "work.finished": finished,
    "work.ready": (index, event) => touch(index, event),
    "work.reviewed": (index, event) =>
      touch(index, event, { review: JSON.stringify({ ...event.payload, at: event.at }) }),
    "work.started": started,
    "work.taken": taken,
    "work.unblocked": (index, event) => touch(index, event, { block: null }),
  },
};
