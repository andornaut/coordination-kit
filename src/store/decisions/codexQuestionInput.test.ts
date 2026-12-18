import { describe, expect, it } from "vitest";

import { ART, GAME, TECH_CODEX } from "../testStore.ts";
import { normalizeCodexQuestion, normalizeQuestionDependencies } from "./codexQuestions.ts";

const actor = { nativeId: ART, role: `${GAME}/art` };
const ref = (n: number) => ({ id: `ag-${String(n).padStart(4, "0")}`, repository: GAME });

describe("normalizeCodexQuestion", () => {
  it("keeps only the caller's thread", () => {
    expect(normalizeCodexQuestion(actor, { thread: ART })).toEqual({ thread: ART });
  });

  it.each([
    ["another session's thread", ART, TECH_CODEX],
    ["a thread that is not a canonical UUID", ART.toUpperCase(), ART.toUpperCase()],
  ])("refuses %s with question-thread-mismatch", (_name, nativeId, thread) => {
    const caller = { ...actor, nativeId };
    expect(() => normalizeCodexQuestion(caller, { thread })).toThrow(
      expect.objectContaining({ code: "question-thread-mismatch" }),
    );
  });
});

describe("normalizeQuestionDependencies", () => {
  it("copies only each dependency's repository and ID", () => {
    const extra = { ...ref(1), note: "dropped" };
    expect(normalizeQuestionDependencies([extra])).toEqual([ref(1)]);
  });

  it.each([
    ["a repeated dependency", [ref(1), ref(1)]],
    ["more than 32 dependencies", Array.from({ length: 33 }, (_, n) => ref(n + 1))],
  ])("refuses %s with invalid-question-dependencies", (_name, dependsOn) => {
    expect(() => normalizeQuestionDependencies(dependsOn)).toThrow(
      expect.objectContaining({ code: "invalid-question-dependencies" }),
    );
  });

  it("accepts exactly 32 distinct dependencies", () => {
    const dependsOn = Array.from({ length: 32 }, (_, n) => ref(n + 1));
    expect(normalizeQuestionDependencies(dependsOn)).toHaveLength(32);
  });
});
