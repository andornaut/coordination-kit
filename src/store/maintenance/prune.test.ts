import { describe, expect, it } from "vitest";

import { clockAt, TEST_CONTEXT } from "../../core/testFixtures.ts";
import { Store } from "../db.ts";
import { listQuestions, openQuestion } from "../decisions/questions.ts";
import { closeMessage, sendMessage } from "../messages/messages.ts";
import { wakeFailureReportId } from "../messages/recovery.ts";
import { takeAll } from "../messages/testInbox.ts";
import { isCurrentWorkAction, sendWorkAction } from "../messages/workActions.ts";
import { recordSession } from "../sessions/sessions.ts";
import { GAME, storeFixture, TECH } from "../testStore.ts";
import { takeAs } from "../work-records/testWork.ts";
import {
  blockWork,
  finishWork,
  readWorkRecord,
  readWorkRecords,
  unblockWork,
} from "../work-records/work.ts";
import { storeForget, storePrune } from "./prune.ts";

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
  // An older release recorded holds; their events stay and project nothing.
  store.append({
    actor: TECH_ACTOR,
    key: "hold.set:h-1",
    kind: "hold.set",
    payload: { crew: TECH_ACTOR.crew, id: "h-1", reason: "Paused", scope: "crew" },
  });
}

describe("store forget", () => {
  it("removes the given work and only the closed messages that name no other work", async () => {
    const { layout } = storeFixture();
    const store = Store.forLayout(TEST_CONTEXT, layout);
    const [gone, kept] = [`${GAME}:adw-0001`, `${GAME}:adw-0002`];
    const link = (work: string) => ({ kind: "work" as const, ref: work });
    for (const work of ["adw-0001", "adw-0002"]) {
      takeAs(store, TECH_ACTOR, { owner: TECH_ACTOR.crew, parent: null, ref: ref(work) });
      finishWork(store, TECH_ACTOR, { owner: TECH_ACTOR.crew, ref: ref(work) });
    }
    const messages = [
      { links: [link(gone)] },
      { item: gone },
      { links: [link(gone), link(kept)] },
      { item: kept, links: [link(gone)] },
      {},
      // Open, unlike the others.
      { links: [link(gone)] },
    ];
    for (const [n, about] of messages.entries()) {
      sendMessage(store, COORDINATOR, { body: "x", id: id(n), to: TECH_ACTOR.crew, ...about });
    }
    takeAll(store, TECH_ACTOR);
    for (const n of [0, 1, 2, 3, 4]) {
      closeMessage(store, TECH_ACTOR, id(n));
    }
    const context = { ...TEST_CONTEXT, layout };
    // The start, take and finish of the work, and the send and close of two messages.
    const before = store.events().length;
    expect(await storeForget(context, new Set([gone]))).toEqual({ after: before - 7, before });
    store.refresh();
    expect([...readWorkRecords(store).values()].map((record) => record.id)).toEqual(["adw-0002"]);
    expect(store.index.rows("messages").map((row) => row.id)).toEqual([id(2), id(3), id(4), id(5)]);
    store.close();
    expect(await storeForget(context, new Set([gone]))).toBeNull();
  });
});

describe("store prune", () => {
  it("keeps the events of open records and reloads a long-lived view", async () => {
    const { layout } = storeFixture();
    const reader = Store.forLayout(TEST_CONTEXT, layout);
    populate(reader);
    const before = {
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
    ]);
    expect(reader.index.get("messages", [id(1)])).toBeUndefined();
    // Sequence columns follow the renumbered events; every other column stays.
    const columns = (row: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(row).filter(([key]) => !key.endsWith("_seq")));
    expect(reader.index.rows("messages").map(columns)).toEqual(before.messages.map(columns));
    expect(listQuestions(reader)).toEqual(before.questions);
    expect(reader.index.rows("wake_state")).toEqual(before.wakes);
    expect(readWorkRecords(reader).get(`${GAME}\nadw-0002`)).toEqual(before.work);
    expect(readWorkRecords(reader).get(`${GAME}\nadw-0001`)?.state).toBe("finished");
    reader.close();
    const again = await storePrune({ ...TEST_CONTEXT, layout });
    expect(again.events).toEqual({ after: kept.length, before: kept.length });
  });

  it("removes with a cutoff only the records that ended before it", async () => {
    const { layout } = storeFixture();
    const during = (day: string, body: (store: Store) => void) => {
      const store = Store.forLayout(
        { ...TEST_CONTEXT, clock: clockAt(`${day}T12:00:00.000Z`) },
        layout,
      );
      body(store);
      store.close();
    };
    const crew = TECH_ACTOR.crew;
    const message = (store: Store, n: number) =>
      sendMessage(store, COORDINATOR, { body: `Message ${n}.`, id: id(n), to: crew });
    const wake = (store: Store, name: string) =>
      store.append({
        actor: TECH_ACTOR,
        key: `wake.claimed:${name}`,
        kind: "wake.claimed",
        payload: {
          conversation: TECH,
          count: 1,
          crew,
          harness: "claude",
          session: "archie-tech",
          wake: name,
        },
      });
    const started = (store: Store, key: string) =>
      recordSession(store, TECH_ACTOR, {
        harness: "claude",
        key,
        session: "archie-tech",
        version: "21.0.0",
      });
    during("2026-11-01", (store) => {
      for (const n of [1, 2]) {
        message(store, n);
      }
      wake(store, "old");
      takeAll(store, TECH_ACTOR, "archie-tech");
      closeMessage(store, TECH_ACTOR, id(1));
      for (const work of ["adw-0001", "adw-0002"]) {
        takeAs(store, TECH_ACTOR, { owner: crew, parent: null, ref: ref(work) });
      }
      finishWork(store, TECH_ACTOR, { owner: crew, ref: ref("adw-0001") });
      started(store, "first");
    });
    during("2026-11-10", (store) => {
      // Both ended after the cutoff, so the events before it stay too.
      closeMessage(store, TECH_ACTOR, id(2));
      finishWork(store, TECH_ACTOR, { owner: crew, ref: ref("adw-0002") });
      message(store, 3);
      wake(store, "new");
      takeAll(store, TECH_ACTOR, "archie-tech");
      closeMessage(store, TECH_ACTOR, id(3));
      // This read takes no message and only settles the wake.
      wake(store, "newest");
      takeAll(store, TECH_ACTOR, "archie-tech");
      for (const key of ["second", "third"]) {
        started(store, key);
      }
    });
    await storePrune({ ...TEST_CONTEXT, layout }, "2026-11-05T00:00:00.000Z");
    const store = Store.forLayout(TEST_CONTEXT, layout);
    expect(store.index.rows("messages").map((row) => [row.id, row.state])).toEqual([
      [id(2), "closed"],
      [id(3), "closed"],
    ]);
    expect(store.index.rows("wakes").map((row) => row.id)).toEqual(["new", "newest"]);
    // The inbox reads that settled the kept wakes stay with them.
    expect(store.index.rows("wake_state")).toEqual([]);
    const kinds = (work: string) =>
      store
        .events()
        .filter(({ payload }) => payload.id === work)
        .map(({ kind }) => kind);
    expect(kinds("adw-0001")).toEqual(["work.finished"]);
    expect(kinds("adw-0002")).toEqual(["work.started", "work.taken", "work.finished"]);
    expect(store.events({ kinds: ["session.started"] })).toHaveLength(2);
    store.close();
    await storePrune({ ...TEST_CONTEXT, layout });
    const all = Store.forLayout(TEST_CONTEXT, layout);
    expect(all.index.rows("messages")).toEqual([]);
    all.close();
  });

  // Prune renumbers the events it keeps, so nothing recorded may be named by a sequence number.
  const send = (store: Store, n: number) =>
    sendMessage(store, COORDINATOR, { body: `Message ${n}.`, id: id(n), to: TECH_ACTOR.crew });

  it("records a take once the journal grows back to the length it had at a kept take", async () => {
    const { layout } = storeFixture();
    const store = Store.forLayout(TEST_CONTEXT, layout);
    for (const n of [1, 2, 3, 4, 5]) {
      send(store, n);
    }
    takeAll(store, TECH_ACTOR);
    const epoch = store.index.get("wake_failures", [TECH_ACTOR.crew])!.read_key as string;
    for (const n of [1, 2, 3, 4]) {
      closeMessage(store, TECH_ACTOR, id(n));
    }
    await storePrune({ ...TEST_CONTEXT, layout });
    store.refresh();
    expect(store.head().seq).toBe(2);
    // The crew's pull epoch, which names its wake failure report, is the same after the prune.
    const after = store.index.get("wake_failures", [TECH_ACTOR.crew])!.read_key as string;
    expect(wakeFailureReportId(TECH_ACTOR.crew, after)).toBe(
      wakeFailureReportId(TECH_ACTOR.crew, epoch),
    );
    for (const n of [6, 7, 8]) {
      send(store, n);
    }
    expect(store.head().seq).toBe(5);
    takeAll(store, TECH_ACTOR);
    expect(store.index.get("messages", [id(6)])?.state).toBe("taken");
    expect(store.head().seq).toBe(6);
    store.close();
  });

  it("records a work transition and keeps its notice current after a prune", async () => {
    const { layout } = storeFixture();
    const store = Store.forLayout(TEST_CONTEXT, layout);
    const work = ref("adw-0001");
    takeAs(store, TECH_ACTOR, { owner: TECH_ACTOR.crew, parent: null, ref: work });
    for (const n of [1, 2, 3]) {
      send(store, n);
      closeMessage(store, TECH_ACTOR, id(n));
    }
    const block = (reason: string) =>
      store.transaction(() => {
        blockWork(store, TECH_ACTOR, { owner: COORDINATOR.crew, reason, ref: work });
        return sendWorkAction(store, TECH_ACTOR, work, "blocked", COORDINATOR.crew);
      });
    const current = (notice: string) =>
      isCurrentWorkAction(store, store.index.get("messages", [notice])!);
    const first = block("first");
    expect(current(first)).toBe(true);
    unblockWork(store, TECH_ACTOR, { ref: work });
    expect(current(first)).toBe(false);
    await storePrune({ ...TEST_CONTEXT, layout });
    store.refresh();
    // The notice of the cleared block still reads as no longer current.
    expect(current(first)).toBe(false);
    for (const n of [4, 5, 6]) {
      send(store, n);
    }
    // The journal is as long as it was at the first block: the second gets its own notice.
    const second = block("second");
    expect(second).not.toBe(first);
    expect(current(second)).toBe(true);
    const cleared = unblockWork(store, TECH_ACTOR, { ref: work });
    expect(cleared.duplicate).toBe(false);
    expect(readWorkRecord(store, work)?.block).toBeNull();
    expect(current(second)).toBe(false);
    store.close();
  });
});
