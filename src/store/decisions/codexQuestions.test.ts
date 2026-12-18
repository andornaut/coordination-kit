import { describe, expect, it } from "vitest";

import { TEST_CLOCK, TEST_HOST } from "../../core/testFixtures.ts";
import { MEMORY, Store } from "../db.ts";
import type { FileProjection } from "../fileProjection.ts";
import { fileRecords } from "../files/records.ts";
import { ART, COORDINATOR, GAME } from "../testStore.ts";
import type { NativeQuestionIdentity } from "../types.ts";
import { dependentQuestions } from "./codexQuestions.ts";
import {
  cancelQuestion,
  listQuestions,
  openQuestion,
  questionHoldGuard,
  recordQuestionAnswer,
} from "./questions.ts";

const actor = { nativeId: ART, role: `${GAME}/art` };
const native = { index: 0, item: "question-item", turn: "question-turn" };
const next = { index: 0, item: "next-item", turn: "next-turn" };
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

/** Append a `question.native-linked` event in its stored shape; no command writes one. */
function legacyLink(store: Store, id: string, identity: NativeQuestionIdentity, attempt = 1) {
  store.append({
    actor,
    key: `question.native-linked:${id}:${attempt}`,
    kind: "question.native-linked",
    payload: { id, native: { ...identity }, thread: ART },
  });
}

/** Append a `question.native-reasked` event in its stored shape; no command writes one. */
function legacyReask(store: Store, id: string, identity: NativeQuestionIdentity, attempt = 1) {
  store.append({
    actor,
    key: `question.native-reasked:${id}:${attempt}`,
    kind: "question.native-reasked",
    payload: { id, native: { ...identity }, thread: ART },
  });
}

describe("Codex question lifecycle", () => {
  it("preserves the exact question, options and dependencies through replay", () => {
    const { question, store } = fixture();
    expect(question).toMatchObject({
      codex: { attempt: 1, native: null, thread: ART },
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

  it("keeps a Claude question's dependencies as its own and replays earlier ones under codex", () => {
    const store = Store.open(TEST_CLOCK, ":memory:");
    const claude = { nativeId: COORDINATOR, role: "game-coordinator" };
    openQuestion(store, claude, {
      dependsOn: [ref],
      harness: "claude",
      id: "q-claude",
      title: "Claude?",
    });
    expect(store.eventByKey("question.opened:q-claude")?.payload).not.toHaveProperty("codex");
    // The shape releases before Coordination Kit 21 recorded for a Codex question.
    store.append({
      actor,
      key: "question.opened:q-earlier",
      kind: "question.opened",
      payload: {
        codex: { dependsOn: [{ ...ref }], thread: ART },
        harness: "codex",
        id: "q-earlier",
        options: null,
        role: actor.role,
        title: "Earlier?",
        work: null,
      },
    });
    for (const replay of [false, true]) {
      if (replay) {
        store.rebuild();
      }
      expect(dependentQuestions(store, ref)).toEqual(["q-claude", "q-earlier"]);
      expect(listQuestions(store)).toMatchObject([
        { dependsOn: [ref], id: "q-claude" },
        { codex: { thread: ART }, dependsOn: [ref], id: "q-earlier" },
      ]);
    }
    store.close();
  });

  it.each([
    { binding: ART, linked: false, name: "the opening thread, unlinked" },
    { binding: ROTATED, linked: true, name: "a rotated binding, linked" },
  ])("answers and cancels by role from $name without native proof", ({ binding, linked }) => {
    const owner = { nativeId: binding, role: actor.role };
    const { store } = fixture();
    openQuestion(store, actor, {
      codex: { thread: ART },
      id: "q-other",
      title: "Other?",
    });
    if (linked) {
      legacyLink(store, "q-palette", native);
      legacyLink(store, "q-other", next);
    }
    const stranger = { nativeId: COORDINATOR, role: "game-coordinator" };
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

  it("rebuilds native link and reask events from a store and a file journal", () => {
    const { question, store } = fixture();
    legacyLink(store, question.id, native);
    legacyReask(store, question.id, native);
    legacyLink(store, question.id, next, 2);
    const expected = { codex: { attempt: 2, native: next, thread: ART }, state: "pending" };
    expect(listQuestions(store)).toMatchObject([expected]);
    const before = listQuestions(store);
    store.rebuild();
    expect(listQuestions(store)).toEqual(before);

    const events = store.events();
    expect(events.map(({ kind }) => kind)).toEqual([
      "question.opened",
      "question.native-linked",
      "question.native-reasked",
      "question.native-linked",
    ]);
    const read = (after = 0) => events.filter(({ seq }) => seq > after);
    const journal: FileProjection = {
      journal: { events: read, withWriter: (body) => body({ commit: () => {}, events: read }) },
      records: () => [],
    };
    const replayed = Store.openFileProjection(TEST_CLOCK, MEMORY, journal);
    expect(listQuestions(replayed)).toEqual(before);
    expect(questionHoldGuard(replayed, actor.role).blocker).toEqual({
      id: "q-palette",
      kind: "question",
      native: { itemId: next.item, turnId: next.turn },
      owner: actor.role,
    });
    expect(replayed.verify()).toEqual(store.verify());
    replayed.close();

    const records = fileRecords(events, { registeredRoles: new Set([actor.role]) });
    const owner = `roles/${encodeURIComponent(actor.role)}`;
    expect(records.map(({ path }) => path)).toEqual(
      [1, 2, 3, 4].map((seq) => `${owner}/questions/q-palette/${seq}.json`),
    );
    expect(dependentQuestions(store, ref)).toEqual(["q-palette"]);
    store.close();
  });
});
