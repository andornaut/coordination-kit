import { isCanonicalUuid } from "../../core/ids.ts";
import type { Store } from "../db.ts";
import { type Actor, type CodexQuestionInput, StoreError, type WorkRef } from "../types.ts";
import { checkRef } from "../work-records/work.ts";

type Reader = Pick<Store, "index">;

export function normalizeCodexQuestion(
  actor: Actor,
  input: CodexQuestionInput,
): CodexQuestionInput {
  if (!isCanonicalUuid(input.thread) || input.thread !== actor.conversation) {
    throw new StoreError("question-thread-mismatch");
  }
  return { thread: input.thread };
}

export function normalizeQuestionDependencies(refs: readonly WorkRef[]): WorkRef[] {
  const dependsOn = refs.map(checkRef);
  const unique = new Set(dependsOn.map(({ id, repository }) => `${repository}:${id}`));
  if (dependsOn.length > 32 || unique.size !== dependsOn.length) {
    throw new StoreError("question-dependencies-invalid");
  }
  return dependsOn;
}

export function readCodexQuestion(store: Reader, id: string): CodexQuestionInput | undefined {
  const row = store.index.get("question_codex", [id]);
  return row === undefined ? undefined : { thread: row.thread as string };
}

export function readQuestionDependencies(
  store: Reader,
  id: string,
): readonly WorkRef[] | undefined {
  const raw = store.index.get("questions", [id])?.dependencies;
  return typeof raw === "string" ? (JSON.parse(raw) as WorkRef[]) : undefined;
}

/** Work fencing uses only explicitly named repository and work pairs, regardless of work owner. */
export function dependentQuestions(store: Reader, ref: WorkRef): string[] {
  return store.index
    .rows("questions")
    .filter((row) => {
      return (
        row.state === "pending" &&
        readQuestionDependencies(store, row.id as string)?.some(
          ({ id, repository }) => id === ref.id && repository === ref.repository,
        )
      );
    })
    .sort((a, b) => Number(a.opened_seq) - Number(b.opened_seq))
    .map((row) => row.id as string);
}
