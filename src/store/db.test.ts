import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { clockAt, TEST_CLOCK, TEST_CONTEXT } from "../core/testFixtures.ts";
import { Store } from "./db.ts";
import { canonicalJson, eventHash, sha256 } from "./eventCodec.ts";
import { fileRecords } from "./files/records.ts";
import { legacyCompletionFingerprint } from "./legacyArchive.ts";
import { closeMessage, messageWithBody, readInbox, sendMessage } from "./messages/messages.ts";
import { recordHistoricalRetention, storeFixture } from "./testStore.ts";
import { GENESIS, type StoredEvent } from "./types.ts";

const SENDER = { nativeId: "00000000-0000-4000-8000-00000000000a", role: "game-coordinator" };
const RECIPIENT = {
  nativeId: "00000000-0000-4000-8000-00000000000b",
  role: "archies-dog-walks/tech",
};

function scratch(): string {
  return join(mkdtempSync(join(tmpdir(), "store-db-")), "coordination");
}

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

function messages(store: Store): unknown[] {
  return [...store.index.rows("messages")].sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

function populate(store: Store): void {
  for (let n = 1; n <= 4; n++) {
    sendMessage(store, SENDER, {
      body: `body ${n}\n`,
      id: uuid(n),
      to: RECIPIENT.role,
    });
  }
  readInbox(store, RECIPIENT);
  closeMessage(store, RECIPIENT, uuid(1), { evidence: ["commit:abc123"], work: "ck-0017" });
  closeMessage(store, RECIPIENT, uuid(2), { supersededBy: uuid(1) });
  recordHistoricalRetention(store, RECIPIENT, uuid(3), {
    nextBoundary: "next review",
    owner: RECIPIENT.role,
    reason: "waiting on art",
  });
}

describe("canonicalJson", () => {
  it("sorts keys at every depth, drops undefined members and refuses non-finite numbers", () => {
    expect(canonicalJson({ b: [{ z: 1, a: null }], a: "x", c: undefined })).toBe(
      '{"a":"x","b":[{"a":null,"z":1}]}',
    );
    expect(() => canonicalJson({ n: Number.NaN })).toThrow("invalid-payload");
  });
});

describe("Store", () => {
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
        to: RECIPIENT.role,
      });
      // The upgrade marker precedes the first write.
      expect(writer.events().map(({ at, kind }) => [kind, at])).toEqual([
        ["store.upgraded", "2026-01-02T03:04:05.000Z"],
        ["msg.sent", "2026-01-02T03:04:05.000Z"],
      ]);
    } finally {
      writer.close();
    }
    const reader = Store.readLayout(TEST_CONTEXT, layout)!;
    try {
      expect(() =>
        reader.append({ actor: SENDER, key: "read-only:1", kind: "test.read-only", payload: {} }),
      ).toThrow("store-read-only");
      expect(reader.events()).toHaveLength(2);
    } finally {
      reader.close();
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

  it("detects an edited payload and refuses to rebuild from a broken chain", () => {
    const path = scratch();
    const store = Store.open(TEST_CLOCK, path);
    populate(store);
    store.close();
    const reopened = Store.open(TEST_CLOCK, path);
    const events = reopened.events();
    const event = events[1]!;
    events[1] = { ...event, payload: { ...event.payload, body: "body X" } };
    expect(() => Store.fromEvents(TEST_CLOCK, events)).toThrow("chain-broken: at seq 2");
    reopened.close();
  });

  it("rebuilds every projection from the events to the same rows", () => {
    const store = Store.open(TEST_CLOCK, scratch());
    populate(store);
    const before = messages(store);
    const wakes = store.index.rows("wake_state");
    const original = store.index.get("messages", [uuid(1)])!;
    store.index.put("messages", [uuid(1)], { ...original, body: "lost" });
    for (const wake of wakes) {
      store.index.remove("wake_state", [wake.role!]);
    }
    const result = store.rebuild();
    expect(result.events).toBe(store.events().length);
    expect(messages(store)).toEqual(before);
    expect(store.index.rows("wake_state")).toEqual(wakes);
    store.close();
  });

  it("replays a reset without reviving retired transports or archive bodies", () => {
    const source = Store.open(TEST_CLOCK, ":memory:");
    const target = RECIPIENT.role;
    const other = SENDER.role;
    const commit = "a".repeat(40);
    const archivedBody = `Historical runner COMPLETE ${commit}`;
    const appendWake = (store: Store, id: string, role: string, message: string) =>
      store.append({
        actor: { nativeId: null, role: null },
        key: `wake.claimed:${id}`,
        kind: "wake.claimed",
        payload: { count: 1, harness: "codex", messages: [message], role, wake: id },
      }).event;
    const anchor = source.append({
      actor: SENDER,
      key: "anchor",
      kind: "test.anchor",
      payload: {},
    });
    const archive = source.append({
      actor: SENDER,
      key: `msg.imported:${uuid(1)}`,
      kind: "msg.imported",
      payload: {
        body: archivedBody,
        bodySha256: sha256(archivedBody),
        from: other,
        id: uuid(1),
        state: "handled",
        to: target,
      },
    }).event;
    sendMessage(source, SENDER, { body: "Completed", id: uuid(2), to: other });
    const retiredWake = appendWake(source, "retired", other, uuid(2));
    // Earlier journals could close a message without an authenticated collection event.
    source.append({
      actor: SENDER,
      key: `msg.closed:${uuid(2)}`,
      kind: "msg.closed",
      payload: { id: uuid(2), state: "handled" },
    });
    sendMessage(source, SENDER, { body: "Still unread", id: uuid(3), to: target });
    const retainedWake = appendWake(source, "retained", target, uuid(3));
    const reset = source.head();
    const entries = source.events().map((event) => {
      if (event.seq === retiredWake.seq) {
        const tombstone = { ...event, payload: {} };
        return {
          event: tombstone,
          reducedDigest: sha256(canonicalJson(tombstone)),
          transportRetired: true,
        };
      }
      if (
        event.kind === "msg.imported" ||
        (event.payload.id === uuid(2) && event.kind === "msg.sent")
      ) {
        const payload = { ...event.payload };
        delete payload.body;
        const reduced = { ...event, payload };
        const reducedDigest = sha256(canonicalJson(reduced));
        return event.kind === "msg.imported"
          ? {
              bodyRetired: true,
              event: reduced,
              reducedDigest,
              legacyArchive: {
                completionFingerprints: [legacyCompletionFingerprint(commit)],
                provenance: "import-only",
              },
            }
          : { bodyRetired: true, event: reduced, reducedDigest };
      }
      return { event };
    });
    source.close();

    const checkpoint = {
      anchor: { hash: anchor.event.hash, seq: anchor.event.seq },
      entries,
      generationReset: reset,
      head: reset,
      registryRevision: 1,
      resetBoundary: true,
      schema: 4,
    };
    const receipt = { digest: sha256(canonicalJson(checkpoint)), head: reset };
    const tail: StoredEvent[] = [];
    const events = (afterSeq = 0) => tail.filter(({ seq }) => seq > afterSeq);
    const open = () =>
      Store.openFileProjection(TEST_CLOCK, ":memory:", {
        checkpoint: { receipt, value: checkpoint },
        journal: {
          events,
          withWriter: (write) =>
            write({ commit: (committed) => void tail.push(...committed), events }),
        },
        records: () => [],
      });
    const store = open();
    try {
      expect(store.generationResetHead()).toEqual(reset);
      expect(store.event(retiredWake.key)).toMatchObject({
        hash: retiredWake.hash,
        payload: {},
        seq: retiredWake.seq,
      });
      expect(store.index.rows("wakes").map(({ id }) => id)).toEqual(["retained"]);
      expect(store.index.get("wake_state", [other])).toMatchObject({
        outstanding: null,
        pending: 0,
      });
      expect(store.index.get("wake_state", [target])).toMatchObject({
        outstanding: retainedWake.payload.wake,
        pending: 1,
      });
      for (const id of [uuid(1), uuid(2)]) {
        const message = messageWithBody(store, id);
        expect(message.bodyExpired).toBe(true);
        expect(message.body).toBeUndefined();
        expect(message.bodyArchived).toBeUndefined();
      }
      expect(messageWithBody(store, uuid(3)).body).toBe("Still unread");
      expect(store.archivedLegacyCompletion(target, commit)).toEqual({
        id: uuid(1),
        seq: archive.seq,
      });
      const written = appendWake(store, "after-reset", target, uuid(3));
      expect(written.prevHash).toBe(reset.hash);
      expect(store.rebuild().head).toEqual(store.head());
      expect(store.index.rows("wakes").map(({ id }) => id)).toEqual(["retained", "after-reset"]);
    } finally {
      store.close();
    }
    const reopened = open();
    try {
      expect(reopened.index.get("wake_state", [target])?.outstanding).toBe("after-reset");
      expect(reopened.index.rows("wakes").map(({ id }) => id)).toEqual(["retained", "after-reset"]);
    } finally {
      reopened.close();
    }
  });

  it("rebuilds a journal holding retired reminder, notice and attention events", () => {
    const store = Store.open(TEST_CLOCK, scratch());
    const system = { nativeId: null, role: null };
    const coordinator = { nativeId: null, role: "game-coordinator" };
    const codex = "00000000-0000-4000-8000-0000000000d3";
    sendMessage(store, SENDER, { body: "b\n", id: uuid(1), to: RECIPIENT.role });
    const wake = (id: string) => {
      const claimed = store.append({
        actor: system,
        key: `wake.claimed:${id}`,
        kind: "wake.claimed",
        payload: {
          conversation: codex,
          count: 1,
          harness: "codex",
          messages: [uuid(1)],
          role: RECIPIENT.role,
          wake: id,
        },
      });
      store.append({
        actor: system,
        key: `wake.completed:${id}`,
        kind: "wake.completed",
        payload: {
          blocker: null,
          detail: null,
          outcome: "accepted",
          role: RECIPIENT.role,
          wake: id,
        },
      });
      return claimed.event.seq;
    };
    wake("w-1");
    store.append({
      actor: system,
      key: "notice.consumed:w-1",
      kind: "notice.consumed",
      payload: {
        conversation: codex,
        id: "w-1",
        item: "item-1",
        role: RECIPIENT.role,
        turn: "turn-1",
      },
    });
    store.append({
      actor: coordinator,
      key: "reminder.claimed:r-1",
      kind: "reminder.claimed",
      payload: {
        harness: "codex",
        id: "r-1",
        nativeId: codex,
        originals: [{ id: uuid(1), wake: "w-1" }],
        revision: 1,
        role: RECIPIENT.role,
      },
    });
    store.append({
      actor: coordinator,
      key: "reminder.settled:r-1",
      kind: "reminder.settled",
      payload: { id: "r-1", outcome: "submitted", reason: "typed" },
    });
    const claimSeq = wake("w-2");
    store.append({
      actor: system,
      key: "notice.released:w-2",
      kind: "notice.released",
      payload: {
        claimSeq,
        conversation: codex,
        id: "w-2",
        inboxReads: [],
        queueId: "queue-w-2",
        reason: "accepted-queue-absent-originals-collected",
        role: RECIPIENT.role,
      },
    });
    sendMessage(store, coordinator, {
      body: "Urgent work remains unread.",
      id: uuid(2),
      links: [{ kind: "unblock-recipient", ref: RECIPIENT.role }],
      to: "game-coordinator",
    });
    store.append({
      actor: coordinator,
      key: `msg.closed:${uuid(2)}`,
      kind: "msg.closed",
      payload: {
        evidence: ["attention-source-cleared"],
        id: uuid(2),
        state: "handled",
        supersededBy: null,
        work: null,
      },
    });
    const before = messages(store);
    const wakes = store.index.rows("wake_state");
    expect(wakes).toContainEqual({ outstanding: null, pending: 1, role: RECIPIENT.role });
    expect(store.rebuild().events).toBe(store.events().length);
    expect(messages(store)).toEqual(before);
    expect(store.index.rows("wake_state")).toEqual(wakes);
    expect(store.index.get("messages", [uuid(2)])).toMatchObject({
      delivered_at: null,
      state: "handled",
    });
    expect(store.index.rows("pending_notices")).toEqual([]);
    expect(store.index.rows("reminder_claims")).toEqual([]);
    expect(store.index.rows("reminder_originals")).toEqual([]);
    const head = store.verify().head;
    store.close();

    // Preserve the exact recorded actor and quarantine it without a registered owner.
    const reopened = Store.open(TEST_CLOCK, store.path);
    try {
      expect(reopened.verify().head).toEqual(head);
      const reminders = reopened.events({ kinds: ["reminder.claimed", "reminder.settled"] });
      expect(reminders.map(({ kind }) => kind)).toEqual(["reminder.claimed", "reminder.settled"]);
      const reconstructed = fileRecords(reminders, {
        registeredRoles: new Set(["app-coordinator"]),
      });
      expect(reconstructed).toEqual(
        reminders.map((event) => ({
          data: expect.objectContaining({
            actor: coordinator,
            quarantine: "coordinator-actor-unverified",
          }),
          path: `legacy/quarantine/${event.seq}.json`,
        })),
      );
    } finally {
      reopened.close();
    }
  });

  it("makes a repeated idempotency key a no-op that returns the stored event", () => {
    const store = Store.open(TEST_CLOCK, scratch());
    const actor = { nativeId: null, role: null };
    const first = store.append({ actor, key: "k-1", kind: "test.noted", payload: { n: 1 } });
    const again = store.append({ actor, key: "k-1", kind: "test.noted", payload: { n: 2 } });
    expect(first.duplicate).toBe(false);
    expect(again).toEqual({ duplicate: true, event: first.event });
    expect(store.events()).toHaveLength(1);
    expect(() => store.append({ actor, key: "k-2", kind: "Bad", payload: {} })).toThrow(
      "invalid-event",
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
          to: RECIPIENT.role,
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
    const repeated = { ...event, prevHash: event.hash, seq: 2 };
    expect(() =>
      Store.fromEvents(TEST_CLOCK, [event, { ...repeated, hash: eventHash(repeated) }]),
    ).toThrow("duplicate-event-key");
    store.close();
  });
});
