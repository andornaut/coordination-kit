import { chmodSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { clockAt, TEST_CLOCK, TEST_CONTEXT } from "../core/testFixtures.ts";
import { readStoreWork } from "../status/sources.ts";
import { Store } from "./db.ts";
import { listQuestions } from "./decisions/questions.ts";
import { canonicalJson, eventHash } from "./eventCodec.ts";
import { storeVerify } from "./maintenance/verify.ts";
import { closeMessage, messageStatus, sendMessage } from "./messages/messages.ts";
import { takeAll } from "./messages/testMessages.ts";
import { recordedEvent } from "./recorded.ts";
import { replayed, storeFixture } from "./testStore.ts";
import { GENESIS, type JsonObject } from "./types.ts";

const SENDER = {
  conversation: "00000000-0000-4000-8000-00000000000a",
  address: "game-coordinator",
};
const RECIPIENT = {
  conversation: "00000000-0000-4000-8000-00000000000b",
  address: "archies-dog-walks/tech",
};

function scratch(): string {
  return join(mkdtempSync(join(tmpdir(), "store-db-")), "coordination");
}

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

function populate(store: Store): void {
  for (let n = 1; n <= 4; n++) {
    sendMessage(store, SENDER, {
      body: `body ${n}\n`,
      id: uuid(n),
      to: RECIPIENT.address,
    });
  }
  takeAll(store, RECIPIENT);
  closeMessage(store, RECIPIENT, uuid(1));
  closeMessage(store, RECIPIENT, uuid(2));
}

describe("canonicalJson", () => {
  it("sorts keys at every depth, drops undefined members and refuses non-finite numbers", () => {
    expect(canonicalJson({ b: [{ z: 1, a: null }], a: "x", c: undefined })).toBe(
      '{"a":"x","b":[{"a":null,"z":1}]}',
    );
    expect(() => canonicalJson({ n: Number.NaN })).toThrow("payload-invalid");
  });
});

describe("Store", () => {
  it("replays events that carry fields nothing reads any more", () => {
    const store = Store.open(TEST_CLOCK, ":memory:");
    sendMessage(store, SENDER, { body: "Old.", id: uuid(1), to: RECIPIENT.address });
    const append = (kind: string, id: string, payload: JsonObject) =>
      store.append({ actor: RECIPIENT, key: `${kind}:${id}`, kind, payload: { id, ...payload } });
    append("question.opened", "q-old", {
      address: RECIPIENT.address,
      dependsOn: [{ id: "ck-0017", repository: "coordination-kit" }],
      message: { bodySha256: "0", id: uuid(1) },
      options: null,
      title: "Old?",
      work: null,
    });
    append("msg.closed", uuid(1), {
      evidence: ["question:q-old"],
      supersededBy: uuid(2),
      work: "coordination-kit:ck-0017",
    });
    const replay = replayed(store);
    const [question] = listQuestions(replay);
    expect(question).toMatchObject({ id: "q-old", state: "pending" });
    expect(Object.keys(question!)).not.toContain("dependsOn");
    expect(messageStatus(replay, uuid(1)).state).toBe("closed");
    store.close();
  });

  it("times each appended event with the store's clock and refuses one through a read-only store", () => {
    const { layout } = storeFixture();
    const writer = Store.forLayout(
      { ...TEST_CONTEXT, clock: clockAt("2026-01-02T03:04:05.000Z") },
      layout,
    );
    try {
      sendMessage(writer, SENDER, {
        body: "Timed.",
        id: uuid(1),
        to: RECIPIENT.address,
      });
      expect(writer.events().map(({ at, kind }) => [kind, at])).toEqual([
        ["msg.sent", "2026-01-02T03:04:05.000Z"],
      ]);
    } finally {
      writer.close();
    }
    const reader = Store.readLayout(layout)!;
    try {
      expect(() =>
        reader.append({ actor: SENDER, key: "read-only:1", kind: "test.read-only", payload: {} }),
      ).toThrow("store-read-only");
      expect(reader.events()).toHaveLength(1);
    } finally {
      reader.close();
    }
  });

  it("distinguishes a missing store from a lock whose parent cannot be read", async () => {
    const { layout } = storeFixture();
    const context = { ...TEST_CONTEXT, layout };
    expect(Store.readLayout(layout)).toBeNull();
    expect(readStoreWork(layout).state).toEqual({ status: "absent" });
    expect(await storeVerify(context)).toMatchObject({ events: 0, verified: true });

    const path = join(layout.varDir, "coordination");
    mkdirSync(path);
    chmodSync(path, 0o000);
    try {
      expect(() => Store.readLayout(layout)).toThrow(expect.objectContaining({ code: "EACCES" }));
      await expect(storeVerify(context)).rejects.toThrow(
        expect.objectContaining({ code: "EACCES" }),
      );
      expect(readStoreWork(layout)).toMatchObject({
        state: { reason: "store-unreadable", status: "unavailable" },
      });
    } finally {
      chmodSync(path, 0o700);
    }
  });

  it("chains every event to the previous hash from the genesis value", () => {
    const store = Store.open(TEST_CLOCK, scratch());
    populate(store);
    const events = store.events();
    expect(events[0]?.prevHash).toBe(GENESIS);
    for (let index = 1; index < events.length; index++) {
      expect(events[index]?.prevHash).toBe(events[index - 1]?.hash);
      expect(events[index]?.seq).toBe(index + 1);
    }
    expect(store.verify()).toEqual({ events: events.length, head: store.head() });
    store.close();
  });

  it("keeps returned events immutable", () => {
    const store = Store.open(TEST_CLOCK, scratch());
    populate(store);
    expect(Object.isFrozen(store.eventAt(1))).toBe(true);
    expect(Object.isFrozen(store.eventAt(1)?.payload)).toBe(true);
    store.close();
  });

  it("refuses an existing key for an event recorded as new, and writes nothing", () => {
    const store = Store.open(TEST_CLOCK, scratch());
    const input = { actor: { conversation: null, address: null }, key: "k", kind: "test.noted" };
    expect(store.record({ ...input, payload: { n: 1 } }).seq).toBe(1);
    expect(() => store.record({ ...input, payload: { n: 2 } })).toThrow("event-key-conflict: k");
    expect(store.head().seq).toBe(1);
    store.close();
  });

  it("makes a repeated idempotency key a no-op that returns the stored event", () => {
    const store = Store.open(TEST_CLOCK, scratch());
    const actor = { conversation: null, address: null };
    const first = store.append({ actor, key: "k-1", kind: "test.noted", payload: { n: 1 } });
    const again = store.append({ actor, key: "k-1", kind: "test.noted", payload: { n: 2 } });
    expect(first.duplicate).toBe(false);
    expect(again).toEqual({ duplicate: true, event: first.event });
    expect(store.events()).toHaveLength(1);
    expect(() => store.append({ actor, key: "k-2", kind: "Bad", payload: {} })).toThrow(
      "event-invalid",
    );
    store.close();
  });

  it("rolls back a failed transaction without leaving an event", () => {
    const store = Store.open(TEST_CLOCK, scratch());
    expect(() =>
      store.transaction(() => {
        sendMessage(store, SENDER, {
          body: "Discard this message",
          id: uuid(1),
          to: RECIPIENT.address,
        });
        throw new Error("abort");
      }),
    ).toThrow("abort");
    expect(store.head()).toEqual({ hash: GENESIS, seq: 0 });
    expect(store.index.rows("messages")).toEqual([]);
    store.close();
  });

  it("rejects a duplicate event key when replaying a detached journal", () => {
    const path = scratch();
    const store = Store.open(TEST_CLOCK, path);
    const { event } = store.append({ actor: SENDER, key: "k", kind: "test.noted", payload: {} });
    const recorded = recordedEvent(event);
    const repeated = { ...recorded, prevHash: event.hash, seq: 2 };
    expect(() =>
      Store.fromEvents(TEST_CLOCK, [recorded, { ...repeated, hash: eventHash(repeated) }]),
    ).toThrow("event-key-duplicate");
    store.close();
  });
});
