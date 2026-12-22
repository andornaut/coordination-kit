// Questions with their answers. Older journals also contain `hold.set` and `hold.released`
// events, which project nothing.
import { payloadText as text } from "../eventCodec.ts";
import { type ProjectionIndex, updateRow } from "../projectionIndex.ts";
import { ensure, type Projection, type StoredEvent } from "../types.ts";

const opened = (index: ProjectionIndex, event: StoredEvent): void => {
  const p = event.payload;
  const id = text(p, "id");
  ensure(index.get("questions", [id]) === undefined, "duplicate-question");
  index.put("questions", [id], {
    closed_at: null,
    ...(p.dependsOn === undefined ? {} : { dependencies: JSON.stringify(p.dependsOn) }),
    id,
    ...(p.message === undefined ? {} : { message: JSON.stringify(p.message) }),
    crew: text(p, "crew"),
    opened_at: event.at,
    opened_seq: event.seq,
    options: p.options == null ? null : JSON.stringify(p.options),
    reason: null,
    session: text(p, "session"),
    state: "pending",
    title: text(p, "title"),
    work: text(p, "work"),
  });
};

/** A session left its crew: its pending questions pass to the lead, or to no session. */
const left = (index: ProjectionIndex, event: StoredEvent): void => {
  const session = text(event.payload, "session");
  for (const row of index.rows("questions")) {
    if (row.state === "pending" && row.session === session) {
      updateRow(index, "questions", [row.id!], { session: text(event.payload, "lead") });
    }
  }
};

/**
 * A recorded answer closes its question. Releases before 27.0.0 also numbered it in
 * `question.answered`, which alone carries the answers of the oldest journals.
 */
const answered = (index: ProjectionIndex, event: StoredEvent): void => {
  const p = event.payload;
  const id = text(p, "id");
  const row = index.get("questions", [id]);
  if (event.kind === "question.answered" && row?.answer_at != null) {
    return;
  }
  ensure(row?.answer_at == null, "duplicate-question-answer");
  const at = text(p, "answeredAt") ?? event.at;
  updateRow(index, "questions", [id], {
    answer_at: at,
    answer_by: text(p, "by"),
    answer_text: text(p, "text"),
    answer_work: text(p, "work"),
    closed_at: at,
    state: "answered",
  });
};

const cancelled = (index: ProjectionIndex, event: StoredEvent): void => {
  updateRow(index, "questions", [text(event.payload, "id")], {
    closed_at: event.at,
    reason: text(event.payload, "reason"),
    state: "cancelled",
  });
};

export const QUESTIONS_PROJECTION: Projection = {
  apply: {
    "question.answer-recorded": answered,
    // An answer recorded without a work item, linked to one before 27.0.0.
    "question.answer-work": (index, event) => {
      updateRow(index, "questions", [text(event.payload, "id")], {
        answer_work: text(event.payload, "work"),
      });
    },
    "question.answered": answered,
    "question.cancelled": cancelled,
    "question.opened": opened,
    "session.left": left,
  },
  tables: ["questions"],
};
