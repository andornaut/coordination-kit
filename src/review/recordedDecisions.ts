import type { Store } from "../store/db.ts";
import type { CodexQuestion } from "../store/decisions/codexQuestions.ts";
import type { QuestionOption } from "../store/decisions/questions.ts";

export interface RecordedDecisions {
  readonly pending: readonly {
    readonly id: string;
    readonly role: string;
    readonly work: string | null;
    /** Older reviews copied this data. Read the canonical question for its current details. */
    readonly codex?: CodexQuestion;
    readonly title?: string;
    readonly options?: readonly QuestionOption[] | null;
  }[];
  /** Latest durable answer per owner. Absent in older reviews. */
  readonly answers?: readonly {
    readonly id: string;
    readonly role: string;
    readonly at: string;
    readonly work: string | null;
  }[];
  readonly recorded: readonly {
    readonly role: string;
    readonly count: number;
    readonly latest: {
      readonly id: string;
      readonly question: string;
      readonly work: string;
    };
  }[];
}

/** Store references only. A local record carries no assertion about the recipient's visible UI. */
export function recordedDecisions(store: Store): RecordedDecisions {
  const questions = store.index.rows("questions");
  const pending = questions
    .filter(({ state }) => state === "pending")
    .sort((left, right) => Number(left.opened_seq) - Number(right.opened_seq))
    .map(({ id, role, work }) => ({
      id: id as string,
      role: role as string,
      work: (work as string | null) ?? null,
    }))
    .sort((left, right) => left.role.localeCompare(right.role));
  const answers = new Map<
    string,
    { seq: number; reference: NonNullable<RecordedDecisions["answers"]>[number] }
  >();
  for (const { decision, id, role, state } of questions) {
    if (state !== "answered" || typeof id !== "string" || typeof role !== "string") {
      continue;
    }
    const numbered =
      typeof decision === "string" ? store.index.get("decisions", [decision]) : undefined;
    const answer = store.index.get("question_answers", [id]) ?? numbered;
    if (answer === undefined || typeof answer.at !== "string") {
      continue;
    }
    // Numbering and legacy backfill can arrive after another answer. Use the first answer event.
    const seq = Math.min(Number(answer.seq), Number(numbered?.seq ?? Infinity));
    if (seq > (answers.get(role)?.seq ?? 0)) {
      const work = answer.work ?? numbered?.work;
      answers.set(role, {
        reference: {
          at: answer.at,
          id,
          role,
          work: typeof work === "string" ? work : null,
        },
        seq,
      });
    }
  }
  const byRole = new Map<
    string,
    { count: number; seq: number; latest: RecordedDecisions["recorded"][number]["latest"] }
  >();
  for (const row of store.index.rows("decisions")) {
    const role = row.role as string;
    const seq = Number(row.seq);
    const previous = byRole.get(role);
    const latest =
      previous !== undefined && previous.seq > seq
        ? previous.latest
        : { id: row.id as string, question: row.question as string, work: row.work as string };
    byRole.set(role, {
      count: (previous?.count ?? 0) + 1,
      latest,
      seq: Math.max(previous?.seq ?? 0, seq),
    });
  }
  return {
    ...(answers.size === 0
      ? {}
      : {
          answers: [...answers.values()]
            .map(({ reference }) => reference)
            .sort((left, right) => left.role.localeCompare(right.role)),
        }),
    pending,
    recorded: [...byRole.keys()].sort().map((role) => {
      const { count, latest } = byRole.get(role)!;
      return { count, latest, role };
    }),
  };
}
