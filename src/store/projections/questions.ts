// Questions, their decisions and holds, and the recorded answers awaiting work-file writeback.
// An answer recorded without a work item is linked to one by a later `question.answer-work`.
import { payloadText as text } from "../eventCodec.ts";
import { type ProjectionIndex, updateRow } from "../projectionIndex.ts";
import { ensure, type Projection, type StoredEvent } from "../types.ts";

const opened = (index: ProjectionIndex, event: StoredEvent): void => {
  const p = event.payload;
  const id = text(p, "id");
  ensure(index.get("questions", [id]) === undefined, "duplicate-question");
  index.put("questions", [id], {
    closed_at: null,
    decision: null,
    ...(p.dependsOn === undefined ? {} : { dependencies: JSON.stringify(p.dependsOn) }),
    id,
    ...(p.message === undefined ? {} : { message: JSON.stringify(p.message) }),
    opened_at: event.at,
    opened_seq: event.seq,
    options: p.options == null ? null : JSON.stringify(p.options),
    reason: null,
    role: text(p, "role"),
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

const answered = (index: ProjectionIndex, event: StoredEvent): void => {
  const p = event.payload;
  const decision = `${text(p, "work")}/D${Number(p.n)}`;
  const answeredAt = text(p, "answeredAt") ?? event.at;
  ensure(index.get("decisions", [decision]) === undefined, "duplicate-decision");
  updateRow(index, "questions", [text(p, "id")], {
    closed_at: answeredAt,
    decision,
    state: "answered",
  });
  index.put("decisions", [decision], {
    at: answeredAt,
    by: text(p, "by"),
    id: decision,
    n: Number(p.n),
    question: text(p, "id"),
    role: text(p, "role"),
    seq: event.seq,
    supersedes: text(p, "supersedes"),
    text: text(p, "text"),
    work: text(p, "work"),
  });
};

const cancelled = (index: ProjectionIndex, event: StoredEvent): void => {
  updateRow(index, "questions", [text(event.payload, "id")], {
    closed_at: event.at,
    reason: text(event.payload, "reason"),
    state: "cancelled",
  });
};

const holdSet = (index: ProjectionIndex, event: StoredEvent): void => {
  const p = event.payload;
  const id = text(p, "id");
  const scope = text(p, "scope")!;
  const [kind, repository, workId] = scope.split(":");
  const work = kind === "work" ? [{ id: workId, repository }] : [];
  ensure(index.get("holds", [id]) === undefined, "duplicate-hold");
  index.put("holds", [id], {
    id,
    reason: text(p, "reason"),
    released_at: null,
    role: text(p, "role"),
    scope,
    set_at: event.at,
    set_seq: event.seq,
    state: "active",
    work: JSON.stringify(work),
  });
};

export const QUESTIONS_PROJECTION: Projection = {
  apply: {
    "hold.released": (index, event) => {
      updateRow(index, "holds", [text(event.payload, "id")], {
        released_at: event.at,
        state: "released",
      });
    },
    "hold.set": holdSet,
    "question.answered": answered,
    "question.cancelled": cancelled,
    "question.opened": opened,
    "session.left": left,
  },
  tables: ["questions", "decisions", "holds"],
};

export const QUESTION_ANSWERS_PROJECTION: Projection = {
  apply: {
    "question.answer-recorded": (index, event) => {
      const p = event.payload;
      const id = text(p, "id");
      const answeredAt = text(p, "answeredAt") ?? event.at;
      ensure(index.get("question_answers", [id]) === undefined, "duplicate-question-answer");
      index.put("question_answers", [id], {
        at: answeredAt,
        by: text(p, "by"),
        id,
        reason: null,
        seq: event.seq,
        status: "pending",
        supersedes: text(p, "supersedes"),
        text: text(p, "text"),
        work: text(p, "work"),
        work_seq: text(p, "work") === null ? null : event.seq,
      });
      updateRow(index, "questions", [id], { closed_at: answeredAt, state: "answered" });
    },
    // An answer recorded without work gets its work item later, once.
    "question.answer-work": (index, event) => {
      const p = event.payload;
      const id = text(p, "id");
      const row = index.get("question_answers", [id]);
      ensure(row !== undefined && row.work === null, "question-answer-work-conflict");
      index.put("question_answers", [id], { ...row, work: text(p, "work"), work_seq: event.seq });
    },
    "question.projection": (index, event) => {
      const p = event.payload;
      updateRow(index, "question_answers", [text(p, "id")], {
        reason: text(p, "reason"),
        status: text(p, "status"),
      });
    },
  },
  tables: ["question_answers"],
};
