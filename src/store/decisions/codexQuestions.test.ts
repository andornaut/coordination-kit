import { describe, expect, it } from "vitest";

import { TEST_CLOCK, TEST_HOST } from "../../core/testFixtures.ts";
import { Store } from "../db.ts";
import { ART, COORDINATOR, GAME, TECH_CODEX } from "../testStore.ts";
import {
  dependentQuestions,
  normalizeCodexQuestion,
  normalizeQuestionDependencies,
} from "./codexQuestions.ts";
import { cancelQuestion, listQuestions, openQuestion, recordQuestionAnswer } from "./questions.ts";

const actor = { conversation: ART, crew: `${GAME}/art` };
const ref = { id: "ag-0001", repository: GAME };
const answer = { text: "Warm.", work: ref.id };
const wording = "Pick a palette.\nWhich do you prefer?";
const options = [{ description: "High saturation", label: "Warm" }, { label: "Cool" }];

function fixture() {
  const store = Store.open(TEST_CLOCK, ":memory:");
  const opened = openQuestion(store, actor, {
    codex: { thread: ART },
    dependsOn: [ref],
    id: "q-palette",
    options,
    title: wording,
    work: ref.id,
  });
  return { question: opened.question, store };
}

const ROTATED = "00000000-0000-4000-8000-0000000000f1";

describe("Codex question lifecycle", () => {
  it("preserves the exact question, options and dependencies through replay", () => {
    const { question, store } = fixture();
    expect(question).toMatchObject({
      codex: { thread: ART },
      dependsOn: [ref],
      options,
      state: "pending",
      title: wording,
    });
    expect(dependentQuestions(store, ref)).toEqual(["q-palette"]);
    expect(dependentQuestions(store, { ...ref, repository: "other" })).toEqual([]);
    const before = listQuestions(store);
    store.index.remove("questions", ["q-palette"]);
    store.rebuild();
    expect(listQuestions(store)).toEqual(before);
    store.close();
  });

  it("keeps a Claude question's dependencies as its own", () => {
    const store = Store.open(TEST_CLOCK, ":memory:");
    const claude = { conversation: COORDINATOR, crew: "game-coordinator" };
    openQuestion(store, claude, {
      dependsOn: [ref],
      harness: "claude",
      id: "q-claude",
      title: "Claude?",
    });
    expect(store.eventByKey("question.opened:q-claude")?.payload).not.toHaveProperty("codex");
    for (const replay of [false, true]) {
      if (replay) {
        store.rebuild();
      }
      expect(dependentQuestions(store, ref)).toEqual(["q-claude"]);
      expect(listQuestions(store)).toMatchObject([{ dependsOn: [ref], id: "q-claude" }]);
    }
    store.close();
  });

  it.each([
    { conversation: ART, name: "the opening thread" },
    { conversation: ROTATED, name: "a rotated conversation" },
  ])("answers and cancels by crew from $name without native proof", ({ conversation }) => {
    const owner = { conversation, crew: actor.crew };
    const { store } = fixture();
    openQuestion(store, actor, {
      codex: { thread: ART },
      id: "q-other",
      title: "Other?",
    });
    const stranger = { conversation: COORDINATOR, crew: "game-coordinator" };
    expect(() => recordQuestionAnswer(TEST_HOST, store, stranger, "q-palette", answer)).toThrow(
      "not-owner",
    );
    expect(() => cancelQuestion(store, stranger, "q-other", "Not needed.")).toThrow("not-owner");
    expect(
      recordQuestionAnswer(TEST_HOST, store, owner, "q-palette", answer).question,
    ).toMatchObject({
      codex: { resolution: null },
      state: "answered",
    });
    expect(dependentQuestions(store, ref)).toEqual([]);
    const cancel = (reason = "Not needed.") => cancelQuestion(store, owner, "q-other", reason);
    expect(cancel()).toMatchObject({
      duplicate: false,
      question: { reason: "Not needed.", state: "cancelled" },
    });
    expect(cancel().duplicate).toBe(true);
    expect(() => cancel("other")).toThrow("already-closed");
    expect(store.eventByKey("question.cancelled:q-other")?.payload).toEqual({
      id: "q-other",
      reason: "Not needed.",
    });
    const before = listQuestions(store);
    store.rebuild();
    expect(listQuestions(store)).toEqual(before);
    store.close();
  });
});

const nth = (n: number) => ({ id: `ag-${String(n).padStart(4, "0")}`, repository: GAME });

describe("normalizeCodexQuestion", () => {
  it("keeps only the caller's thread", () => {
    expect(normalizeCodexQuestion(actor, { thread: ART })).toEqual({ thread: ART });
  });

  it.each([
    ["another session's thread", ART, TECH_CODEX],
    ["a thread that is not a canonical UUID", ART.toUpperCase(), ART.toUpperCase()],
  ])("refuses %s with question-thread-mismatch", (_name, conversation, thread) => {
    const caller = { ...actor, conversation };
    expect(() => normalizeCodexQuestion(caller, { thread })).toThrow(
      expect.objectContaining({ code: "question-thread-mismatch" }),
    );
  });
});

describe("normalizeQuestionDependencies", () => {
  it("copies only each dependency's repository and ID", () => {
    const extra = { ...nth(1), note: "dropped" };
    expect(normalizeQuestionDependencies([extra])).toEqual([nth(1)]);
  });

  it.each([
    ["a repeated dependency", [nth(1), nth(1)]],
    ["more than 32 dependencies", Array.from({ length: 33 }, (_, n) => nth(n + 1))],
  ])("refuses %s with invalid-question-dependencies", (_name, dependsOn) => {
    expect(() => normalizeQuestionDependencies(dependsOn)).toThrow(
      expect.objectContaining({ code: "invalid-question-dependencies" }),
    );
  });

  it("accepts exactly 32 distinct dependencies", () => {
    const dependsOn = Array.from({ length: 32 }, (_, n) => nth(n + 1));
    expect(normalizeQuestionDependencies(dependsOn)).toHaveLength(32);
  });
});
