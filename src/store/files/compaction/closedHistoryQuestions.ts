import { isCanonicalUuid } from "../../../core/ids.ts";
import { type Json, ROLE, type StoredEvent } from "../../types.ts";
import { WORK_ID } from "../../work-records/work.ts";

interface QuestionHistory {
  readonly owner: string;
  readonly openingWork: Json | undefined;
  resolution?: StoredEvent;
  recorded?: StoredEvent;
  assignedWork?: string;
}

/** Only owner-authenticated question transitions can release a message body's question link. */
export function questionHistory(events: readonly StoredEvent[]) {
  const questions = new Map<string, QuestionHistory | null>();
  for (const event of events) {
    const { actor, key, kind, payload } = event;
    const { id, work } = payload;
    // Projection events report Markdown writeback. Even a failed writeback leaves an answer intact.
    if (
      typeof id !== "string" ||
      (kind !== "question.opened" &&
        kind !== "question.answered" &&
        kind !== "question.cancelled" &&
        kind !== "question.answer-recorded" &&
        kind !== "question.answer-work")
    ) {
      continue;
    }
    const { role } = actor;
    if (
      role === null ||
      !ROLE.test(role) ||
      !isCanonicalUuid(actor.nativeId) ||
      actor.worker !== undefined ||
      key !== `${kind}:${id}`
    ) {
      questions.set(id, null);
      continue;
    }
    if (kind === "question.opened" && !questions.has(id) && payload.role === role) {
      questions.set(id, { openingWork: work, owner: role });
      continue;
    }
    const history = questions.get(id);
    if (history?.owner !== role || !advanceQuestion(history, event)) {
      questions.set(id, null);
    }
  }
  return (id: string) => {
    const history = questions.get(id);
    if (history == null) {
      return "unknown";
    }
    return history.resolution === undefined ? "open" : "closed";
  };
}

function advanceQuestion(history: QuestionHistory, event: StoredEvent): boolean {
  const { kind, payload } = event;
  const { work } = payload;
  const { assignedWork, openingWork, recorded, resolution } = history;
  if (kind === "question.answer-work") {
    if (
      recorded?.payload.work !== null ||
      assignedWork !== undefined ||
      typeof work !== "string" ||
      !WORK_ID.test(work) ||
      (resolution?.kind === "question.answered" && resolution.payload.work !== work)
    ) {
      return false;
    }
    history.assignedWork = work;
    return true;
  }
  if (kind === "question.answer-recorded") {
    if (
      recorded !== undefined ||
      resolution?.kind === "question.cancelled" ||
      typeof payload.text !== "string" ||
      payload.text.trim() === "" ||
      typeof payload.by !== "string" ||
      !ROLE.test(payload.by) ||
      (work !== null && (typeof work !== "string" || !WORK_ID.test(work))) ||
      (openingWork != null && openingWork !== work) ||
      (resolution !== undefined &&
        (resolution.payload.work !== work || !sameAnswer(resolution, event)))
    ) {
      return false;
    }
    history.recorded = event;
    history.resolution ??= event;
    return true;
  }
  if (
    (kind === "question.cancelled" && resolution === undefined) ||
    (kind === "question.answered" &&
      payload.role === history.owner &&
      (resolution === undefined ||
        (resolution.kind === "question.answer-recorded" &&
          typeof work === "string" &&
          WORK_ID.test(work) &&
          ((assignedWork ?? resolution.payload.work) === null ||
            (assignedWork ?? resolution.payload.work) === work) &&
          sameAnswer(event, resolution))))
  ) {
    history.resolution = event;
    return true;
  }
  return false;
}

function sameAnswer(numbered: StoredEvent, recorded: StoredEvent): boolean {
  return (
    numbered.payload.by === recorded.payload.by &&
    numbered.payload.text === recorded.payload.text &&
    numbered.payload.supersedes === recorded.payload.supersedes
  );
}
