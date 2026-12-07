import { expect, it } from "vitest";

import { TEST_CLOCK, TEST_HOST } from "../core/testFixtures.ts";
import { Store } from "../store/db.ts";
import {
  answerQuestion,
  cancelQuestion,
  openQuestion,
  recordQuestionAnswer,
} from "../store/decisions/questions.ts";
import { COORDINATOR, GAME, TECH } from "../store/testStore.ts";
import { recordedDecisions } from "./recordedDecisions.ts";

it("reports pending store questions and recorded decision references by their owning role", () => {
  const store = Store.open(TEST_CLOCK, ":memory:");
  try {
    const tech = { nativeId: TECH, role: `${GAME}/tech` };
    const coordinator = { nativeId: COORDINATOR, role: "game-coordinator" };
    openQuestion(store, tech, { id: "q-palette", title: "Choose a palette", work: "ag-0001" });
    openQuestion(store, tech, { id: "q-font", title: "Choose a font" });
    openQuestion(store, coordinator, {
      codex: { dependsOn: [{ id: "ag-0001", repository: GAME }], thread: COORDINATOR },
      id: "q-policy",
      options: [{ label: "Keep", description: "Retain the current policy" }],
      title: "Choose a policy",
    });
    openQuestion(store, coordinator, { id: "q-cancelled", title: "Choose a different policy" });
    answerQuestion(TEST_HOST, store, tech, "q-palette", { text: "Warm.", work: "ag-0001" });
    answerQuestion(TEST_HOST, store, tech, "q-font", {
      text: "Keep the current one.",
      work: "ag-0001",
    });
    cancelQuestion(store, coordinator, "q-cancelled", "Already resolved");

    expect(recordedDecisions(store)).toEqual({
      answers: [{ at: TEST_CLOCK().toISOString(), id: "q-font", role: tech.role, work: "ag-0001" }],
      pending: [{ id: "q-policy", role: "game-coordinator", work: null }],
      recorded: [
        {
          count: 2,
          latest: { id: "ag-0001/D2", question: "q-font", work: "ag-0001" },
          role: tech.role,
        },
      ],
    });
  } finally {
    store.close();
  }
});

it("orders durable answers by the first answer instead of later numbering or backfill", () => {
  const store = Store.open(TEST_CLOCK, ":memory:");
  try {
    const owner = { nativeId: TECH, role: `${GAME}/tech` };
    openQuestion(store, owner, { id: "q-legacy", title: "Original question" });
    openQuestion(store, owner, { id: "q-current", title: "Current question" });
    answerQuestion(TEST_HOST, store, owner, "q-legacy", { text: "A", work: "ag-0001" });
    recordQuestionAnswer(TEST_HOST, store, owner, "q-current", { text: "B" });
    recordQuestionAnswer(TEST_HOST, store, owner, "q-legacy");

    expect(recordedDecisions(store).answers).toEqual([
      { at: TEST_CLOCK().toISOString(), id: "q-current", role: owner.role, work: null },
    ]);
  } finally {
    store.close();
  }
});
