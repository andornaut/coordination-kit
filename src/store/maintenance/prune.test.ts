import { describe, expect, it } from "vitest";

import { TEST_CONTEXT } from "../../core/testFixtures.ts";
import { Store } from "../db.ts";
import {
  listHolds,
  listQuestions,
  openQuestion,
  releaseHold,
  setHold,
} from "../decisions/questions.ts";
import { closeMessage, sendMessage } from "../messages/messages.ts";
import { takeAll } from "../messages/testInbox.ts";
import { recordSession } from "../sessions/sessions.ts";
import { GAME, storeFixture, TECH } from "../testStore.ts";
import { takeAs } from "../work-records/testWork.ts";
import { finishWork, readWorkRecords } from "../work-records/work.ts";
import { storePrune } from "./prune.ts";

const COORDINATOR = {
  conversation: "00000000-0000-4000-8000-0000000000c1",
  crew: "game-coordinator",
};
const TECH_ACTOR = { conversation: TECH, crew: `${GAME}/tech` };
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ref = (work: string) => ({ id: work, repository: GAME });

function populate(store: Store): void {
  for (const n of [1, 2, 3]) {
    sendMessage(store, COORDINATOR, { body: `Message ${n}.`, id: id(n), to: TECH_ACTOR.crew });
  }
  takeAll(store, TECH_ACTOR);
  closeMessage(store, TECH_ACTOR, id(1));
  sendMessage(store, COORDINATOR, { body: "Unread.", id: id(4), to: TECH_ACTOR.crew });
  for (const work of ["adw-0001", "adw-0002"]) {
    takeAs(store, TECH_ACTOR, { owner: TECH_ACTOR.crew, parent: null, ref: ref(work) });
  }
  finishWork(store, TECH_ACTOR, { owner: TECH_ACTOR.crew, ref: ref("adw-0001") });
  for (const key of ["first", "second"]) {
    recordSession(store, TECH_ACTOR, {
      harness: "claude",
      key,
      session: "archie-tech",
      version: "21.0.0",
    });
  }
  openQuestion(store, TECH_ACTOR, { title: "Which palette?" });
  setHold(store, TECH_ACTOR, { reason: "Paused", scope: "crew" });
  releaseHold(store, TECH_ACTOR, `h-${GAME}-tech-1`);
}

describe("store prune", () => {
  it("keeps the events of open records and reloads a long-lived view", async () => {
    const { layout } = storeFixture();
    const reader = Store.forLayout(TEST_CONTEXT, layout);
    populate(reader);
    const before = {
      holds: listHolds(reader),
      messages: reader.index.rows("messages").filter(({ id: message }) => message !== id(1)),
      questions: listQuestions(reader),
      wakes: reader.index.rows("wake_state"),
      work: readWorkRecords(reader).get(`${GAME}\nadw-0002`),
    };
    const total = reader.head().seq;
    const result = await storePrune({ ...TEST_CONTEXT, layout });
    expect(result).toMatchObject({
      events: { after: result.head.seq, before: total },
      schema: 1,
      wakeReceipts: { kept: 0, locks: 0, receipts: 0 },
    });
    reader.refresh();
    const kept = reader.events();
    expect(kept.map(({ seq }) => seq)).toEqual(kept.map((_, offset) => offset + 1));
    expect(kept.map(({ kind }) => kind)).toEqual([
      "msg.sent",
      "msg.sent",
      "msg.taken",
      "msg.sent",
      "work.started",
      "work.taken",
      "work.finished",
      "session.started",
      "question.opened",
      "hold.set",
      "hold.released",
    ]);
    expect(reader.index.get("messages", [id(1)])).toBeUndefined();
    // Sequence columns follow the renumbered events; every other column stays.
    const columns = (row: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(row).filter(([key]) => !key.endsWith("_seq")));
    expect(reader.index.rows("messages").map(columns)).toEqual(before.messages.map(columns));
    expect(listQuestions(reader)).toEqual(before.questions);
    expect(listHolds(reader)).toEqual(before.holds);
    expect(reader.index.rows("wake_state")).toEqual(before.wakes);
    expect(readWorkRecords(reader).get(`${GAME}\nadw-0002`)).toEqual(before.work);
    expect(readWorkRecords(reader).get(`${GAME}\nadw-0001`)?.state).toBe("finished");
    reader.close();
    const again = await storePrune({ ...TEST_CONTEXT, layout });
    expect(again.events).toEqual({ after: kept.length, before: kept.length });
  });
});
