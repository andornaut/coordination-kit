import { describe, expect, it } from "vitest";

import { clockAt, TEST_HOST } from "../../core/testFixtures.ts";
import type { Actor } from "../../registry/schema.ts";
import { Store } from "../db.ts";
import { COORDINATOR, TECH } from "../testStore.ts";
import {
  type AnswerRequest,
  assignAnswerWork,
  cancelQuestion,
  keepAnswerInStore,
  listHolds,
  listQuestions,
  numberRecordedAnswer,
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

/** The decision rows in recording order, optionally of one work item. */
function decisions(store: Store, work?: string) {
  return store.index
    .rows("decisions")
    .filter((row) => work === undefined || row.work === work)
    .sort((a, b) => Number(a.seq) - Number(b.seq));
}

/** Answer as `question answer` does: record the answer, then number its decision. */
function answer(
  store: Store,
  actor: Actor,
  id: string,
  input: AnswerRequest,
  fileNumbers: readonly number[] = [],
) {
  recordQuestionAnswer(TEST_HOST, store, actor, id, input);
  return numberRecordedAnswer(store, actor, id, fileNumbers);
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

  it("records numbered decisions, supersedes and duplicates, and lists them", () => {
    const store = memory();
    openQuestion(store, TECH_ACTOR, { id: "q-a", title: "First" });
    openQuestion(store, TECH_ACTOR, { id: "q-b", title: "Second", work: "ag-0001" });
    openQuestion(store, COORDINATOR_ACTOR, { id: "q-c", title: "Third" });
    openQuestion(store, TECH_ACTOR, { id: "q-d", title: "Fourth", work: "ag-0002" });
    const first = answer(
      store,
      TECH_ACTOR,
      "q-a",
      { text: "Use the warm palette.", work: "ag-0001" },
      [1],
    );
    expect(first).toMatchObject({
      decision: {
        at: "2026-11-19T15:00:00.000Z",
        by: "user",
        id: "ag-0001/D2",
        question: "q-a",
        crew: TECH_CREW,
        supersedes: null,
        text: "Use the warm palette.",
        work: "ag-0001",
      },
      duplicate: false,
      n: 2,
      question: { decision: "ag-0001/D2", state: "answered" },
    });
    expect(
      answer(store, TECH_ACTOR, "q-a", { text: "Use the warm palette.", work: "ag-0001" }),
    ).toMatchObject({ duplicate: true, n: 2 });
    expect(
      codeOf(() => answer(store, TECH_ACTOR, "q-a", { text: "Other.", work: "ag-0001" })),
    ).toBe("already-closed");
    expect(codeOf(() => answer(store, TECH_ACTOR, "q-b", { text: "No.", work: "ag-0002" }))).toBe(
      "work-mismatch",
    );
    // A decision it supersedes must exist; the recorded answer then waits for its numbering.
    expect(
      codeOf(() =>
        answer(store, TECH_ACTOR, "q-d", { supersedes: "D9", text: "No.", work: "ag-0002" }),
      ),
    ).toBe("invalid-supersedes");
    const second = answer(store, TECH_ACTOR, "q-b", {
      supersedes: "D2",
      text: "Use the cool palette.",
      work: "ag-0001",
    });
    expect(second.decision).toMatchObject({ id: "ag-0001/D3", supersedes: "ag-0001/D2" });
    answer(store, COORDINATOR_ACTOR, "q-c", {
      by: "game-coordinator",
      text: "Keep.",
      work: "gc-0001",
    });
    expect(decisions(store).map((row) => row.id)).toEqual([
      "ag-0001/D2",
      "ag-0001/D3",
      "gc-0001/D1",
    ]);
    expect(decisions(store, "ag-0001")).toHaveLength(2);
    expect(listQuestions(store, { states: ["answered"] })).toHaveLength(4);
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

  it("preserves the receipt and reserves the numbering key for a store-only answer", () => {
    const store = memory();
    const id = "q-paper";
    const input = { text: "Use linen.", work: "demo-0001" };
    openQuestion(store, TECH_ACTOR, { id, title: "Paper?" });
    recordQuestionAnswer(TEST_HOST, store, TECH_ACTOR, id, input);
    const receipt = store.eventByKey(`question.answer-recorded:${id}`);
    const kept = keepAnswerInStore(store, TECH_ACTOR, id);
    const key = `question.answered:${id}`;
    const reserved = store.eventByKey(key);
    expect(reserved?.kind).toBe("question.projection");
    expect(
      store.append({ actor: TECH_ACTOR, key, kind: "question.answered", payload: { id } }),
    ).toEqual({
      duplicate: true,
      event: reserved,
    });
    store.rebuild();
    const head = store.head();
    expect(keepAnswerInStore(store, TECH_ACTOR, id)).toEqual({ ...kept, duplicate: true });
    expect(codeOf(() => numberRecordedAnswer(store, TECH_ACTOR, id, []))).toBe(
      "question-store-only",
    );
    expect(store.eventByKey(`question.answer-recorded:${id}`)).toEqual(receipt);
    expect(store.head()).toEqual(head);
    expect(decisions(store)).toEqual([]);
  });

  it("closes a question answered without work, then numbers it once work is supplied", () => {
    const store = memory();
    openQuestion(store, TECH_ACTOR, { id: "q-a", title: "Ship it?" });
    openQuestion(store, TECH_ACTOR, { id: "q-b", title: "Which font?" });
    expect(questionHoldGuard(store, TECH_CREW, null)).toMatchObject({ blocker: { id: "q-a" } });
    expect(
      codeOf(() =>
        recordQuestionAnswer(TEST_HOST, store, TECH_ACTOR, "q-a", {
          supersedes: "D1",
          text: "Yes.",
        }),
      ),
    ).toBe("question-work-required");
    const answered = recordQuestionAnswer(TEST_HOST, store, TECH_ACTOR, "q-a", { text: "Yes." });
    expect(answered).toMatchObject({
      duplicate: false,
      question: { answer: { text: "Yes.", work: null }, decision: null, state: "answered" },
    });
    expect(store.eventByKey("question.answer-recorded:q-a")?.payload.work).toBeNull();
    expect(questionHoldGuard(store, TECH_CREW, null)).toMatchObject({ blocker: { id: "q-b" } });
    cancelQuestion(store, TECH_ACTOR, "q-b", "Not needed");
    expect(questionHoldGuard(store, TECH_CREW, null)).toEqual({ status: "clear" });
    expect(decisions(store)).toEqual([]);
    expect(codeOf(() => numberRecordedAnswer(store, TECH_ACTOR, "q-a", []))).toBe(
      "question-work-required",
    );
    // A later answer for the same item is numbered first: the earlier one joins on assignment.
    openQuestion(store, TECH_ACTOR, { id: "q-c", title: "Colour?", work: "ag-0001" });
    recordQuestionAnswer(TEST_HOST, store, TECH_ACTOR, "q-c", { text: "Warm." });
    expect(
      recordQuestionAnswer(TEST_HOST, store, TECH_ACTOR, "q-a", { text: "Yes." }),
    ).toMatchObject({ duplicate: true, question: { answer: { work: null } } });
    expect(assignAnswerWork(store, TECH_ACTOR, "q-a", "ag-0001")).toMatchObject({
      duplicate: false,
      question: { answer: { work: "ag-0001" }, state: "answered", work: null },
    });
    expect(assignAnswerWork(store, TECH_ACTOR, "q-a", "ag-0001").duplicate).toBe(true);
    expect(codeOf(() => assignAnswerWork(store, TECH_ACTOR, "q-a", "ag-0002"))).toBe(
      "work-mismatch",
    );
    expect(
      codeOf(() =>
        recordQuestionAnswer(TEST_HOST, store, TECH_ACTOR, "q-a", {
          text: "Yes.",
          work: "ag-0002",
        }),
      ),
    ).toBe("work-mismatch");
    expect(codeOf(() => numberRecordedAnswer(store, TECH_ACTOR, "q-a", []))).toBe(
      "decision-predecessor-pending",
    );
    expect(numberRecordedAnswer(store, TECH_ACTOR, "q-c", []).n).toBe(1);
    expect(numberRecordedAnswer(store, TECH_ACTOR, "q-a", []).decision).toMatchObject({
      id: "ag-0001/D2",
      question: "q-a",
      text: "Yes.",
    });
    const before = [listQuestions(store), decisions(store)];
    store.rebuild();
    expect([listQuestions(store), decisions(store)]).toEqual(before);
  });
});
