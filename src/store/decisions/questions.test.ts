import { describe, expect, it } from "vitest";

import { clockAt, TEST_HOST } from "../../core/testFixtures.ts";
import type { Actor } from "../../registry/schema.ts";
import { Store } from "../db.ts";
import { COORDINATOR, TECH } from "../testStore.ts";
import {
  type AnswerRequest,
  cancelQuestion,
  listHolds,
  listQuestions,
  openQuestion,
  publicText,
  questionHoldGuard,
  recordQuestionAnswer,
  releaseHold,
  setHold,
} from "./questions.ts";

const TECH_CREW = "archies-dog-walks/tech";
const TECH_ACTOR = { conversation: TECH, crew: TECH_CREW };
const COORDINATOR_ACTOR = { conversation: COORDINATOR, crew: "game-coordinator" };

function answer(store: Store, actor: Actor, id: string, input: AnswerRequest) {
  return recordQuestionAnswer(TEST_HOST, store, actor, id, input);
}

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
  it("allocates crew-scoped IDs per crew and keeps explicit IDs", () => {
    const store = memory();
    const first = openQuestion(store, TECH_ACTOR, { title: "Pick a palette" });
    const second = openQuestion(store, TECH_ACTOR, { title: "Pick a font", work: "ag-0001" });
    const own = openQuestion(store, COORDINATOR_ACTOR, { title: "Policy wording" });
    const explicit = openQuestion(store, TECH_ACTOR, { id: "q-custom-1", title: "Explicit" });
    expect(first.question).toMatchObject({
      crew: TECH_CREW,
      id: "q-archies-dog-walks-tech-1",
      state: "pending",
    });
    expect(second.question.id).toBe("q-archies-dog-walks-tech-2");
    expect(own.question.id).toBe("q-game-coordinator-1");
    expect(explicit.question.id).toBe("q-custom-1");
    expect(openQuestion(store, TECH_ACTOR, { title: "Third" }).question.id).toBe(
      "q-archies-dog-walks-tech-3",
    );
  });

  it("treats a repeated open as a no-op and any other reuse as a conflict", () => {
    const store = memory();
    const options = [{ description: "Recommended", label: "Yes" }, { label: "No" }];
    openQuestion(store, TECH_ACTOR, { id: "q-a", options, title: "Ship it?" });
    expect(
      openQuestion(store, TECH_ACTOR, { id: "q-a", options, title: "Ship it?" }),
    ).toMatchObject({ duplicate: true, question: { options } });
    expect(codeOf(() => openQuestion(store, TECH_ACTOR, { id: "q-a", title: "Other" }))).toBe(
      "id-conflict",
    );
    expect(
      codeOf(() => openQuestion(store, COORDINATOR_ACTOR, { id: "q-a", title: "Ship it?" })),
    ).toBe("id-conflict");
  });

  it("records an answer once, defaulting its work to the question's", () => {
    const store = memory();
    openQuestion(store, TECH_ACTOR, { id: "q-a", title: "First" });
    openQuestion(store, TECH_ACTOR, { id: "q-b", title: "Second", work: "ag-0001" });
    expect(answer(store, TECH_ACTOR, "q-a", { text: "Use the warm palette." })).toMatchObject({
      duplicate: false,
      question: {
        answer: { at: "2026-11-19T15:00:00.000Z", by: "user", text: "Use the warm palette." },
        closedAt: "2026-11-19T15:00:00.000Z",
        state: "answered",
      },
    });
    expect(answer(store, TECH_ACTOR, "q-a", { text: "Use the warm palette." }).duplicate).toBe(
      true,
    );
    expect(codeOf(() => answer(store, TECH_ACTOR, "q-a", { text: "Other." }))).toBe(
      "already-closed",
    );
    expect(codeOf(() => answer(store, TECH_ACTOR, "q-b", { text: "No.", work: "ag-0002" }))).toBe(
      "work-mismatch",
    );
    expect(
      answer(store, TECH_ACTOR, "q-b", { by: "game-coordinator", text: "Keep." }).question.answer,
    ).toMatchObject({ by: "game-coordinator", work: "ag-0001" });
  });

  it("replays the answers and decisions of earlier releases", () => {
    const store = memory();
    for (const id of ["q-a", "q-b", "q-c"]) {
      openQuestion(store, TECH_ACTOR, { id, title: id });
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
    const numbered = { ...recorded, crew: TECH_CREW, n: 1, work: "ag-0001" };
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
    store.rebuild();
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
      expect(codeOf(() => publicText(TEST_HOST, text))).toMatch(/^(text-not-public|invalid-text)$/);
    }
  });

  it("cancels once and refuses a cancel after an answer", () => {
    const store = memory();
    openQuestion(store, TECH_ACTOR, { id: "q-a", title: "First" });
    expect(cancelQuestion(store, TECH_ACTOR, "q-a", "Superseded by the plan")).toMatchObject({
      duplicate: false,
      question: { reason: "Superseded by the plan", state: "cancelled" },
    });
    expect(cancelQuestion(store, TECH_ACTOR, "q-a", "Superseded by the plan").duplicate).toBe(true);
    expect(codeOf(() => answer(store, TECH_ACTOR, "q-a", { text: "Yes.", work: "ag-0001" }))).toBe(
      "already-closed",
    );
  });
});

const AG_WORK = "work:art-kit:ag-0001";

describe("holds", () => {
  it("sets holds owned by the caller and lets only the owner release them", () => {
    const store = memory();
    expect(
      setHold(store, TECH_ACTOR, { id: "h-1", reason: "Waiting on art", scope: AG_WORK }),
    ).toMatchObject({ duplicate: false, hold: { crew: TECH_CREW, state: "active" } });
    setHold(store, TECH_ACTOR, { id: "h-2", reason: "Paused", scope: "crew" });
    setHold(store, COORDINATOR_ACTOR, {
      id: "h-3",
      reason: "Cutover",
      scope: "app:archies-dog-walks",
    });
    expect(
      setHold(store, TECH_ACTOR, { id: "h-1", reason: "Waiting on art", scope: AG_WORK }).duplicate,
    ).toBe(true);
    for (const scope of ["team", "work:ag-0001"]) {
      expect(codeOf(() => setHold(store, TECH_ACTOR, { id: "h-4", reason: "x", scope }))).toBe(
        "invalid-scope",
      );
    }
    expect(codeOf(() => releaseHold(store, COORDINATOR_ACTOR, "h-1"))).toBe("not-owner");
    expect(releaseHold(store, TECH_ACTOR, "h-1")).toMatchObject({
      duplicate: false,
      hold: { state: "released" },
    });
    expect(releaseHold(store, TECH_ACTOR, "h-1").duplicate).toBe(true);
    expect(
      codeOf(() =>
        setHold(store, TECH_ACTOR, { id: "h-1", reason: "Waiting on art", scope: AG_WORK }),
      ),
    ).toBe("id-conflict");
    expect(listHolds(store, { states: ["active"] }).map((hold) => hold.id)).toEqual(["h-2", "h-3"]);
    // The app hold holds every crew of the app, so it is listed for Tech too.
    expect(listHolds(store, { crews: [TECH_CREW] }).map((hold) => hold.id)).toEqual([
      "h-1",
      "h-2",
      "h-3",
    ]);
  });
});

describe("wake guard", () => {
  it("blocks the asker on its pending question and the crew on a crew hold, then clears", () => {
    const store = memory();
    const asker = { ...TECH_ACTOR, session: "tech-2" };
    openQuestion(store, asker, { id: "q-a", title: "Ship it?" });
    expect(questionHoldGuard(store, TECH_CREW, "tech-2")).toEqual({
      blocker: { id: "q-a", kind: "question", owner: TECH_CREW },
      reason: "recipient-question-pending",
      status: "blocked",
    });
    expect(questionHoldGuard(store, TECH_CREW, "tech")).toEqual({ status: "clear" });
    cancelQuestion(store, TECH_ACTOR, "q-a", "Answered in the plan");
    setHold(store, TECH_ACTOR, { id: "h-work", reason: "Scoped", scope: AG_WORK });
    expect(questionHoldGuard(store, TECH_CREW, null)).toEqual({ status: "clear" });
    setHold(store, TECH_ACTOR, { id: "h-crew", reason: "Paused", scope: "crew" });
    expect(questionHoldGuard(store, TECH_CREW, null)).toEqual({
      blocker: { id: "h-crew", kind: "hold", owner: TECH_CREW },
      reason: "recipient-hold-active",
      status: "blocked",
    });
    releaseHold(store, TECH_ACTOR, "h-crew");
    expect(questionHoldGuard(store, TECH_CREW, null)).toEqual({ status: "clear" });
  });
});
