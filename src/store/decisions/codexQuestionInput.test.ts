import { describe, expect, it } from "vitest";

import { ART, GAME, TECH_CODEX } from "../testStore.ts";
import { normalizeCodexQuestion } from "./codexQuestions.ts";

const actor = { nativeId: ART, role: `${GAME}/art` };
const ref = (n: number) => ({ id: `ag-${String(n).padStart(4, "0")}`, repository: GAME });

describe("normalizeCodexQuestion", () => {
  it("keeps the caller's thread and copies only each dependency's repository and ID", () => {
    const extra = { ...ref(1), note: "dropped" };
    expect(normalizeCodexQuestion(actor, { dependsOn: [extra], thread: ART })).toEqual({
      dependsOn: [ref(1)],
      thread: ART,
    });
  });

  it.each([
    ["another session's thread", ART, TECH_CODEX],
    ["a thread that is not a canonical UUID", ART.toUpperCase(), ART.toUpperCase()],
  ])("refuses %s with question-thread-mismatch", (_name, nativeId, thread) => {
    const caller = { ...actor, nativeId };
    expect(() => normalizeCodexQuestion(caller, { dependsOn: [], thread })).toThrow(
      expect.objectContaining({ code: "question-thread-mismatch" }),
    );
  });

  it.each([
    ["a repeated dependency", [ref(1), ref(1)]],
    ["more than 32 dependencies", Array.from({ length: 33 }, (_, n) => ref(n + 1))],
  ])("refuses %s with invalid-question-dependencies", (_name, dependsOn) => {
    expect(() => normalizeCodexQuestion(actor, { dependsOn, thread: ART })).toThrow(
      expect.objectContaining({ code: "invalid-question-dependencies" }),
    );
  });

  it("accepts exactly 32 distinct dependencies", () => {
    const dependsOn = Array.from({ length: 32 }, (_, n) => ref(n + 1));
    expect(normalizeCodexQuestion(actor, { dependsOn, thread: ART }).dependsOn).toHaveLength(32);
  });
});
