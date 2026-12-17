import { describe, expect, it } from "vitest";

import { clockAt, TEST_CLOCK } from "../../../core/testFixtures.ts";
import { MEMORY, Store } from "../../db.ts";
import { openQuestion, recordQuestionAnswer } from "../../decisions/questions.ts";
import { canonicalJson, normalizeLinks, sha256 } from "../../eventCodec.ts";
import type { FileProjection } from "../../fileProjection.ts";
import {
  closeMessage,
  messageHistory,
  messageRows,
  messageStatus,
  messageWithBody,
  readInbox,
  sendMessage,
} from "../../messages/messages.ts";
import { recordSession } from "../../sessions/handoffs.ts";
import { type Actor, type Json, type StoredEvent, UNBOUND_MESSAGE_SENDER } from "../../types.ts";
import { prepareGenerationResetCheckpoint } from "./generationResetCheckpoint.ts";
import { legacyCheckpoint } from "./testCheckpoint.ts";

const SENDER = { nativeId: "00000000-0000-4000-8000-00000000000a", role: "sample-kit" };
const RECIPIENT = { nativeId: "00000000-0000-4000-8000-00000000000b", role: "sample-game/tech" };
const RUNNER = { nativeId: null, role: "delivery-kit" };
const CLOCK = "2026-11-21T00:00:00.000Z";
const ORIGINAL = {
  body: "Old handled body with a qualified replacement.",
  id: "00000000-0000-4000-8000-000000000010",
  intent: "queue" as const,
  links: [
    { kind: "work", ref: "sk-0001" },
    { kind: "request", ref: "request-1" },
  ],
  to: RECIPIENT.role,
};
const OPEN = "00000000-0000-4000-8000-000000000020";
const LEGACY = "00000000-0000-4000-8000-000000000030";
const LEGACY_EMPTY = "00000000-0000-4000-8000-000000000040";
const DISPOSITION = { evidence: ["work/sk-0001#replacement"], work: "sk-0001" };

/**
 * A Coordination Kit 19 store compacted by the removed `store compact`: an old session's `cwd`, a
 * runner tick's `detail` and two closed originals' bodies are reduced; an empty imported body and
 * an open original are kept. `archived` also seals legacy archive metadata, as schema 3.
 */
function compactedFixture(store: Store, archived: boolean) {
  const session = (key: string) =>
    recordSession(store, RECIPIENT, { harness: "codex", key, version: "3.4.4" });
  const importMessage = (id: string, body: string) =>
    store.append({
      actor: SENDER,
      key: `msg.imported:${id}`,
      kind: "msg.imported",
      payload: {
        body,
        bodySha256: sha256(body),
        createdAt: CLOCK,
        from: SENDER.role,
        id,
        intent: "queue",
        links: [],
        state: "sent",
        to: RECIPIENT.role,
      },
    }).event;
  const historicalClose = (id: string) =>
    store.append({
      actor: RECIPIENT,
      key: `msg.closed:${id}`,
      kind: "msg.closed",
      payload: { evidence: [], id, state: "handled", supersededBy: null, work: null },
    });

  const anchor = session("anchor");
  const oldSession = store.append({
    actor: RECIPIENT,
    key: "session.started:old",
    kind: "session.started",
    payload: { ...RECIPIENT, cwd: "/synthetic/old", harness: "codex", version: "3.4.4" },
  }).event;
  const oldTick = store.append({
    actor: RUNNER,
    key: "bus.event:slot-old",
    kind: "bus.event",
    payload: {
      appId: "sample-game",
      at: CLOCK,
      detail: "Schedule slot-old",
      id: "slot-old",
      key: "slot-old",
      kind: "runner",
      schema: 1,
      sha: null,
      status: null,
      type: "scheduled-status",
      work: null,
    },
  }).event;
  // The original as Coordination Kit 19 sent it, with an intent and no worker.
  const original = store.append({
    actor: SENDER,
    key: `msg.sent:${ORIGINAL.id}`,
    kind: "msg.sent",
    payload: {
      body: ORIGINAL.body,
      bodySha256: sha256(ORIGINAL.body),
      createdAt: CLOCK,
      from: SENDER.role,
      id: ORIGINAL.id,
      intent: ORIGINAL.intent,
      links: normalizeLinks(ORIGINAL.links) as unknown as Json,
      to: RECIPIENT.role,
      worker: null,
    },
  }).event;
  const legacy = importMessage(LEGACY, "Archived legacy text.");
  closeMessage(store, RECIPIENT, ORIGINAL.id, DISPOSITION);
  historicalClose(LEGACY);
  session("recent");
  importMessage(LEGACY_EMPTY, "");
  historicalClose(LEGACY_EMPTY);
  sendMessage(store, SENDER, { body: "Current original", id: OPEN, to: RECIPIENT.role });

  const proof = legacyCheckpoint(
    store.events(),
    anchor,
    new Set([oldSession.seq, oldTick.seq, original.seq, legacy.seq]),
    archived ? new Set([LEGACY]) : new Set(),
  );
  return {
    legacy,
    oldSession,
    oldTick,
    original,
    proof: { receipt: proof.receipt, value: proof.checkpoint },
  };
}

/** Projections without message bodies, which a reduced original no longer carries. */
function operationalState(store: Store) {
  const rows = (states: Parameters<typeof messageRows>[2]) =>
    messageRows(store, RECIPIENT.role, states).map((row) =>
      Object.fromEntries(Object.entries(row).filter(([key]) => key !== "body")),
    );
  return {
    closed: rows(["handled", "superseded"]),
    open: rows(["delivered", "sent"]),
    runner: store.index.rows("bus_events").toSorted((a, b) => Number(a.seq) - Number(b.seq)),
    sessions: store.index.rows("sessions"),
    wakes: store.index.rows("wake_state"),
  };
}

function journal(tail: StoredEvent[]): FileProjection {
  const events = (afterSeq = 0) => tail.filter(({ seq }) => seq > afterSeq);
  return {
    journal: {
      events,
      withWriter: (body) =>
        body({
          commit: (batch) => {
            tail.push(...batch);
          },
          events,
        }),
    },
    records: () => [],
  };
}

describe("Coordination Kit 19 compacted store replay", () => {
  it.each([
    ["schema 2", false],
    ["schema 3 with legacy archive metadata", true],
  ])(
    "preserves projections, expired bodies, deduplication and ordinary appends (%s)",
    (_name, archived) => {
      const source = Store.open(clockAt(CLOCK), MEMORY);
      try {
        const { legacy, oldSession, oldTick, original, proof } = compactedFixture(source, archived);
        expect(proof.value.schema).toBe(archived ? 3 : 2);
        const tail: StoredEvent[] = [];
        const projection = { ...journal(tail), checkpoint: proof };
        const store = Store.openFileProjection(clockAt(CLOCK), MEMORY, projection);
        try {
          expect(store.verify()).toEqual(source.verify());
          expect(store.compactedEventSequences()).toEqual(
            new Set([oldSession.seq, oldTick.seq, original.seq, legacy.seq]),
          );
          expect(operationalState(store)).toEqual(operationalState(source));
          expect(store.eventByKey(oldSession.key)?.payload).not.toHaveProperty("cwd");
          expect(store.eventByKey("session.started:anchor")).toEqual(
            source.eventByKey("session.started:anchor"),
          );
          expect(store.index.rows("sessions")).toMatchObject([
            { cwd: null, role: RECIPIENT.role, version: "3.4.4" },
          ]);
          expect(store.eventByKey(oldTick.key)?.payload).not.toHaveProperty("detail");
          expect(store.eventByKey(legacy.key)?.payload).not.toHaveProperty("body");

          const unchanged = messageStatus(source, ORIGINAL.id);
          expect(unchanged).toMatchObject({ evidence: DISPOSITION.evidence, state: "handled" });
          expect(messageStatus(store, ORIGINAL.id)).toEqual(unchanged);
          expect(messageWithBody(store, ORIGINAL.id)).toEqual({ ...unchanged, bodyExpired: true });
          expect(messageWithBody(store, LEGACY)).toEqual({
            ...messageStatus(source, LEGACY),
            bodyExpired: true,
            ...(archived ? { bodyArchived: "recipient-closed" } : {}),
          });
          expect(messageWithBody(store, LEGACY_EMPTY)).toHaveProperty("body", "");
          expect(messageWithBody(store, LEGACY_EMPTY)).not.toHaveProperty("bodyExpired");
          expect(messageWithBody(store, OPEN)).toEqual(messageWithBody(source, OPEN));

          // History is metadata only, so an expired body and a present one look the same.
          const history = (from: Store) =>
            messageHistory(from).filter(({ kind }) => kind.startsWith("msg."));
          expect(history(store)).toEqual(history(source));

          expect(sendMessage(store, SENDER, { ...ORIGINAL, body: "Different text" })).toEqual({
            duplicate: true,
            message: unchanged,
          });
          expect(closeMessage(store, RECIPIENT, ORIGINAL.id, DISPOSITION).duplicate).toBe(true);
          expect(() => sendMessage(store, RUNNER, ORIGINAL)).toThrow("id-conflict");
          expect(tail).toEqual([]);
          const key = `msg.sent:${ORIGINAL.id}`;
          const full = source.eventByKey(key)!;
          const { body, ...metadata } = full.payload;
          expect(body).toBe(ORIGINAL.body);
          expect(store.eventByKey(key)).toEqual({ ...full, payload: metadata });

          const sent = { body: "A later original", id: "00000000-0000-4000-8000-000000000060" };
          sendMessage(store, SENDER, { ...sent, to: RECIPIENT.role });
          sendMessage(source, SENDER, { ...sent, to: RECIPIENT.role });
          expect(tail).toEqual(source.events({ afterSeq: proof.receipt.head.seq }));
          const reopened = Store.openFileProjection(clockAt(CLOCK), MEMORY, projection);
          try {
            expect(reopened.rebuild()).toEqual(source.verify());
            expect(operationalState(reopened)).toEqual(operationalState(source));
            expect(messageWithBody(reopened, ORIGINAL.id)).toHaveProperty("bodyExpired", true);
            expect(messageWithBody(reopened, LEGACY_EMPTY)).toHaveProperty("body", "");
          } finally {
            reopened.close();
          }
        } finally {
          store.close();
        }
      } finally {
        source.close();
      }
    },
  );

  it("requires a qualified receipt and rejects modified reduced events during open, verify and rebuild", () => {
    const source = Store.open(clockAt(CLOCK), MEMORY);
    try {
      const { legacy, oldSession, proof } = compactedFixture(source, false);
      const checkpoint = proof.value;
      const prefix = checkpoint.entries.map(({ event }) => event);
      // Reduced events never pass as an ordinary journal.
      expect(() => Store.openFileProjection(TEST_CLOCK, MEMORY, journal(prefix))).toThrow(
        "chain-broken",
      );
      expect(() =>
        Store.openFileProjection(TEST_CLOCK, MEMORY, {
          ...journal([]),
          checkpoint: { ...proof, receipt: { ...proof.receipt, digest: "unqualified" } },
        }),
      ).toThrow("checkpoint-digest-mismatch");
      // A reduced event changed inside a resealed checkpoint no longer matches its reduced digest.
      const entries = checkpoint.entries.map((entry) =>
        entry.event.seq === legacy.seq
          ? { ...entry, event: { ...entry.event, payload: { ...entry.event.payload, to: "x/y" } } }
          : entry,
      );
      const edited = { ...checkpoint, entries };
      expect(() =>
        Store.openFileProjection(TEST_CLOCK, MEMORY, {
          ...journal([]),
          checkpoint: {
            receipt: { ...proof.receipt, digest: sha256(canonicalJson(edited)) },
            value: edited,
          },
        }),
      ).toThrow("chain-broken");

      const tail: StoredEvent[] = [];
      const store = Store.openFileProjection(TEST_CLOCK, MEMORY, {
        ...journal(tail),
        checkpoint: proof,
      });
      try {
        const unread = source.append({
          actor: RUNNER,
          key: "bus.event:next",
          kind: "bus.event",
          payload: { detail: "Normally hashed tail input" },
        }).event;
        // The tail is hashed in full: a reduction there breaks the chain.
        tail.push({ ...unread, payload: {} });
        expect(() => store.rebuild()).toThrow("chain-broken");
        expect(store.head()).toEqual(proof.receipt.head);
        tail.pop();
        expect(Reflect.set(store.eventAt(oldSession.seq)!.payload, "version", "altered")).toBe(
          false,
        );
        expect(store.verify().head).toEqual(proof.receipt.head);
      } finally {
        store.close();
      }
    } finally {
      source.close();
    }
  });
});

describe("checkpointed legacy message decisions", () => {
  it("replays historical receipts and preserves the legacy decline close", () => {
    const source = Store.open(clockAt(CLOCK), MEMORY);
    try {
      sendMessage(source, SENDER, { ...ORIGINAL, body: "Current original", id: OPEN, links: [] });
      const anchor = source.events()[0]!;
      closeMessage(source, RECIPIENT, OPEN);
      const unbound = { nativeId: null, role: UNBOUND_MESSAGE_SENDER };
      const runnerLookalike = { nativeId: "unverified", role: RUNNER.role };
      // Originals as earlier releases recorded them, with an intent and unbound or runner senders.
      const append = (id: string, body: string, actor: Actor = unbound) => {
        source.append({
          actor,
          key: `msg.sent:${id}`,
          kind: "msg.sent",
          payload: {
            body,
            bodySha256: sha256(body),
            createdAt: CLOCK,
            from: actor.role,
            id,
            intent: "queue",
            links: [],
            to: RECIPIENT.role,
            worker: null,
          },
        });
        return { message: messageStatus(source, id) };
      };
      const declined = append("pending-decline", "Decline fixture.").message;
      const approved = append("pending-approve", "Approve fixture.", runnerLookalike).message;
      const noReceipt = append("no-decision", "No legacy decision.", runnerLookalike).message;
      const generated = append("generated", "Runner fixture.", RUNNER).message;
      expect(approved).toMatchObject({ senderVerification: "declared" });
      expect(generated).toMatchObject({ senderVerification: "declared" });
      const linked = append("00000000-0000-4000-8000-000000000050", "Linked original.").message;
      readInbox(source, RECIPIENT);
      openQuestion(source, RECIPIENT, { id: "q-linked", message: linked.id, title: "Inspect?" });
      recordQuestionAnswer("fixture", source, RECIPIENT, "q-linked", { text: "Inspect only." });
      closeMessage(source, RECIPIENT, generated.id);
      const legacyReceipt = (
        store: Store,
        { bodySha256, id }: typeof declined,
        kind: "prompt" | "answer",
        fields: Record<string, string>,
      ) =>
        store.append({
          actor: RECIPIENT,
          key: `msg.decision.${kind}:${id}`,
          kind: "msg.decision",
          payload: {
            id,
            bodySha256,
            promptId: `q-msg-${sha256(`${id}:${bodySha256}`)}`,
            ...fields,
          },
        });
      source.transaction(() => {
        for (const original of [declined, approved]) {
          legacyReceipt(source, original, "prompt", {
            promptRef: `prompt:${original.id}`,
            status: "pending",
          });
        }
        legacyReceipt(source, approved, "answer", {
          scope: "Inspect the fixture",
          status: "approved",
          userReply: "reply:approved",
        });
      });
      const { checkpoint, receipt } = prepareGenerationResetCheckpoint(
        source.events(),
        {
          head: source.head(),
          messageIds: new Set<string>(),
          registryRevision: 7,
          wakeEventSequences: new Set<number>(),
        },
        anchor,
      );
      const tail: StoredEvent[] = [];
      const projection = { ...journal(tail), checkpoint: { receipt, value: checkpoint } };
      const reopened = Store.openFileProjection(clockAt(CLOCK), MEMORY, projection);
      try {
        expect(
          closeMessage(reopened, RECIPIENT, linked.id, { question: "q-linked" }).message.evidence,
        ).toEqual(["question:q-linked"]);
        expect(closeMessage(reopened, RECIPIENT, noReceipt.id)).toMatchObject({
          duplicate: false,
          message: { state: "handled", senderVerification: "declared" },
        });
        expect(closeMessage(reopened, RECIPIENT, noReceipt.id).duplicate).toBe(true);
        const beforeDecline = tail.length;
        expect(readInbox(reopened, RECIPIENT).messages).toMatchObject([
          {
            decision: {
              display: "attested",
              promptRef: "prompt:pending-decline",
              id: expect.stringMatching(/^q-msg-/),
              status: "pending",
            },
            id: declined.id,
          },
          { decision: { scope: "Inspect the fixture", status: "approved" }, id: approved.id },
        ]);
        reopened.transaction(() => {
          legacyReceipt(reopened, declined, "answer", {
            status: "declined",
            userReply: "reply:declined",
          });
          reopened.append({
            actor: RECIPIENT,
            key: `msg.closed:${declined.id}`,
            kind: "msg.closed",
            payload: {
              id: declined.id,
              state: "handled",
              work: null,
              supersededBy: null,
              evidence: [],
            },
          });
        });
        expect(() => closeMessage(reopened, RECIPIENT, declined.id)).toThrow("message-declined");
        expect(tail.slice(beforeDecline).map(({ kind }) => kind)).toEqual([
          "msg.decision",
          "msg.closed",
        ]);
        expect(readInbox(reopened, RECIPIENT).messages.map(({ id }) => id)).toEqual([approved.id]);
        reopened.rebuild();
        expect(
          messageHistory(reopened)
            .filter((entry) => entry.kind === "msg.decision" && entry.detail.id === declined.id)
            .map((entry) => entry.detail.status),
        ).toEqual(["pending", "declined"]);
        expect(
          readInbox(reopened, RECIPIENT, { all: true }).messages.find(
            (message) => message.id === declined.id,
          )?.decision,
        ).toMatchObject({
          promptRef: "prompt:pending-decline",
          userReply: "reply:declined",
          status: "declined",
        });
        expect(messageStatus(reopened, declined.id)).toMatchObject({
          decision: { id: expect.stringMatching(/^q-msg-/), status: "declined" },
          senderVerification: "declared",
        });
      } finally {
        reopened.close();
      }
    } finally {
      source.close();
    }
  });
});
