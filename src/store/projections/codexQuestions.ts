// The Codex thread of each Codex-scoped question and the native resolution of its prompt.
import { type ProjectionIndex, updateRow } from "../projectionIndex.ts";
import type { CodexQuestionInput, Projection, StoredEvent } from "../types.ts";

function resolution(index: ProjectionIndex, event: StoredEvent): void {
  if (event.payload.nativeResolution !== undefined) {
    updateRow(index, "question_codex", [event.payload.id as string], {
      resolution: JSON.stringify(event.payload.nativeResolution),
    });
  }
}

export const QUESTION_CODEX_PROJECTION: Projection = {
  apply: {
    "question.answer-recorded": resolution,
    "question.cancelled": resolution,
    "question.opened": (index, event) => {
      const { codex, id } = event.payload;
      if (codex !== undefined) {
        const { thread } = codex as unknown as CodexQuestionInput;
        index.put("question_codex", [id as string], {
          id: id as string,
          resolution: "null",
          thread,
        });
      }
    },
  },
  tables: ["question_codex"],
};
