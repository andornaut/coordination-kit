import { describe, expect, it } from "vitest";

import { clockAt, TEST_HOST } from "../../core/testFixtures.ts";
import { Store } from "../db.ts";
import { COORDINATOR, TECH } from "../testStore.ts";
import {
  cancelQuestion,
  listQuestions,
  openQuestion,
  publicText,
  questionGuard,
} from "./questions.ts";

const TECH_ADDRESS = "archies-dog-walks/tech";
const TECH_ACTOR = { conversation: TECH, address: TECH_ADDRESS };
const COORDINATOR_ACTOR = { conversation: COORDINATOR, address: "game-coordinator" };

function memory(): Store {
  return Store.open(clockAt("2026-11-19T15:00:00.000Z"), ":memory:");
}

function codeOf(body: () => unknown): string | undefined {
  try {
    body();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe("questions", () => {
  it("allocates role-scoped IDs per role and keeps explicit IDs", () => {
    const store = memory();
    const first = openQuestion(store, TECH_ACTOR, { text: "Pick a palette" });
    const second = openQuestion(store, TECH_ACTOR, { text: "Pick a font", work: "ag-0001" });
    const own = openQuestion(store, COORDINATOR_ACTOR, { text: "Policy wording" });
    const explicit = openQuestion(store, TECH_ACTOR, { id: "q-custom-1", text: "Explicit" });
    expect(first.question).toMatchObject({
      address: TECH_ADDRESS,
      id: "q-archies-dog-walks-tech-1",
      state: "pending",
    });
    expect(second.question.id).toBe("q-archies-dog-walks-tech-2");
    expect(own.question.id).toBe("q-game-coordinator-1");
    expect(explicit.question.id).toBe("q-custom-1");
    expect(openQuestion(store, TECH_ACTOR, { text: "Third" }).question.id).toBe(
      "q-archies-dog-walks-tech-3",
    );
  });

  it("refuses an unknown question with its ID, and a long reason", () => {
    const store = memory();
    expect(() => cancelQuestion(store, TECH_ACTOR, "q-none", "No.")).toThrow(
      "question-unknown: q-none",
    );
    const reason = "x".repeat(1001);
    expect(() => cancelQuestion(store, TECH_ACTOR, "q-none", reason)).toThrow("reason-invalid");
  });

  it("treats a repeated open as a no-op and any other reuse as a conflict", () => {
    const store = memory();
    const options = ["Yes", "No"];
    openQuestion(store, TECH_ACTOR, { id: "q-a", options, text: "Ship it?" });
    expect(openQuestion(store, TECH_ACTOR, { id: "q-a", options, text: "Ship it?" })).toMatchObject(
      {
        duplicate: true,
        question: { options: [{ label: "Yes" }, { label: "No" }] },
      },
    );
    expect(codeOf(() => openQuestion(store, TECH_ACTOR, { id: "q-a", text: "Other" }))).toBe(
      "id-conflict",
    );
    expect(
      codeOf(() => openQuestion(store, COORDINATOR_ACTOR, { id: "q-a", text: "Ship it?" })),
    ).toBe("id-conflict");
  });

  it("replays the answers and decisions of earlier releases", () => {
    const store = memory();
    for (const id of ["q-a", "q-b", "q-c"]) {
      openQuestion(store, TECH_ACTOR, { id, text: id });
    }
    const old = (key: string, kind: string, payload: Record<string, string | number | null>) =>
      store.append({ actor: TECH_ACTOR, key, kind, payload });
    const recorded = { by: "user", supersedes: null, text: "Yes.", work: null };
    old("question.answer-recorded:q-a", "question.answer-recorded", { ...recorded, id: "q-a" });
    old("question.answer-work:q-a", "question.answer-work", { id: "q-a", work: "ag-0001" });
    old("question.projection:q-a:1", "question.projection", {
      id: "q-a",
      reason: null,
      status: "applied",
    });
    const numbered = { ...recorded, address: TECH_ADDRESS, n: 1, work: "ag-0001" };
    old("question.answered:q-a", "question.answered", { ...numbered, id: "q-a" });
    old("question.answer-recorded:q-b", "question.answer-recorded", { ...recorded, id: "q-b" });
    old("question.answered:q-b", "question.projection", {
      id: "q-b",
      reason: null,
      status: "store-only",
    });
    old("question.answered:q-c", "question.answered", {
      ...numbered,
      id: "q-c",
      n: 2,
      text: "No.",
    });
    expect(
      listQuestions(store).map(({ answer: given, id, state }) => ({ given, id, state })),
    ).toEqual([
      {
        given: { at: expect.any(String), by: "user", text: "Yes.", work: "ag-0001" },
        id: "q-a",
        state: "answered",
      },
      {
        given: { at: expect.any(String), by: "user", text: "Yes.", work: null },
        id: "q-b",
        state: "answered",
      },
      {
        given: { at: expect.any(String), by: "user", text: "No.", work: "ag-0001" },
        id: "q-c",
        state: "answered",
      },
    ]);
  });

  it("keeps decision text public", () => {
    expect(publicText(TEST_HOST, "Use the warm palette.")).toBe("Use the warm palette.");
    expect(publicText("other-host", `Built on ${TEST_HOST}.`)).toBe(`Built on ${TEST_HOST}.`);
    for (const text of [
      `Built on ${TEST_HOST.toUpperCase()}.`,
      "See /home/someone/notes",
      "Session 00000000-0000-4000-8000-000000000001",
      "two\nlines",
    ]) {
      expect(codeOf(() => publicText(TEST_HOST, text))).toMatch(/^(text-not-public|text-invalid)$/);
    }
  });
});

describe("wake guard", () => {
  it("blocks the asker on its pending question, then clears", () => {
    const store = memory();
    const asker = { ...TECH_ACTOR, session: "tech-2" };
    openQuestion(store, asker, { id: "q-a", text: "Ship it?" });
    expect(questionGuard(store, TECH_ADDRESS, "tech-2")).toEqual({
      blocker: { id: "q-a", kind: "question", owner: TECH_ADDRESS },
      reason: "recipient-question-pending",
      status: "blocked",
    });
    expect(questionGuard(store, TECH_ADDRESS, "tech")).toEqual({ status: "clear" });
    cancelQuestion(store, TECH_ACTOR, "q-a", "Answered in the plan");
    expect(questionGuard(store, TECH_ADDRESS, "tech-2")).toEqual({ status: "clear" });
  });
});
