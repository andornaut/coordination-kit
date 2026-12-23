// The Codex thread of each Codex-scoped question.
import type { CodexQuestionInput, Projection } from "../types.ts";

export const QUESTION_CODEX_PROJECTION: Projection = {
  apply: {
    "question.opened": (index, event) => {
      const { codex, id } = event.payload;
      if (codex !== undefined) {
        const { thread } = codex as unknown as CodexQuestionInput;
        index.put("question_codex", [id as string], { id: id as string, thread });
      }
    },
  },
};
