import { describe, expect, it } from "vitest";

import { clockAt, TEST_CLOCK } from "../../../core/testFixtures.ts";
import { MEMORY, Store } from "../../db.ts";
import { openQuestion, recordQuestionAnswer } from "../../decisions/questions.ts";
import { canonicalJson, sha256 } from "../../eventCodec.ts";
import type { FileProjection } from "../../fileProjection.ts";
import {
  closeMessage,
  exportSince,
  messageHistory,
  messageStatus,
  messageWithBody,
  readInbox,
  recipientMessages,
  sendMessage,
} from "../../messages/messages.ts";
import { recordSession } from "../../sessions/handoffs.ts";
import { type Actor, type StoredEvent, UNBOUND_MESSAGE_SENDER } from "../../types.ts";
import { prepareCompactionCheckpoint, verifyCompactionSource } from "./checkpoint.ts";

const SENDER = { nativeId: "00000000-0000-4000-8000-00000000000a", role: "sample-kit" };
const RECIPIENT = { nativeId: "00000000-0000-4000-8000-00000000000b", role: "sample-game/tech" };
const RUNNER = { nativeId: null, role: "delivery-kit" };
const CLOCK = "2026-11-21T00:00:00.000Z";
const SINCE = "2026-11-20T00:00:00.000Z";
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
const LEGACY = "legacy-old";
const LEGACY_EMPTY = "legacy-empty";
const OPEN = "00000000-0000-4000-8000-000000000020";
const DISPOSITION = { evidence: ["work/sk-0001#replacement"], work: "sk-0001" };

function fixture(store: Store) {
  const session = (key: string) =>
    recordSession(store, RECIPIENT, {
      harness: "codex",
      key,
      version: "3.4.4",
    });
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
  const tick = (id: string) =>
    store.append({
      actor: RUNNER,
      key: `bus.event:${id}`,
      kind: "bus.event",
      payload: {
        at: CLOCK,
        detail: `Schedule ${id}`,
        appId: "sample-game",
        id,
        key: id,
        kind: "runner",
        schema: 1,
        sha: null,
        status: null,
        type: "scheduled-status",
        work: null,
      },
    }).event;

  const anchor = session("anchor");
  const oldSession = store.append({
    actor: RECIPIENT,
    key: "session.started:old",
    kind: "session.started",
    payload: { ...RECIPIENT, cwd: "/synthetic/old", harness: "codex", version: "3.4.4" },
  }).event;
  expect(store.index.rows("sessions")[0]?.cwd).toBe("/synthetic/old");
  const oldTick = tick("slot-old");
  sendMessage(store, SENDER, ORIGINAL);
  const legacy = importMessage(LEGACY, "Archived legacy text.");
  closeMessage(store, RECIPIENT, ORIGINAL.id, DISPOSITION);
  historicalClose(LEGACY);
  for (let index = 0; index < 100; index += 1) {
    const id = `recent-${index}`;
    session(id);
    tick(`slot-${index}`);
    importMessage(id, `Body ${index}`);
    historicalClose(id);
  }
  importMessage(LEGACY_EMPTY, "");
  historicalClose(LEGACY_EMPTY);
  sendMessage(store, SENDER, { ...ORIGINAL, body: "Current original", id: OPEN, links: [] });

  const events = store.events();
  const scope = {
    registeredGames: new Set(["sample-game"]),
    registeredRoles: new Set([SENDER.role, RECIPIENT.role]),
    registryRevision: 7,
    verifiedEvidence: {
      head: store.head(),
      messageIds: new Set([ORIGINAL.id, LEGACY]),
      registryRevision: 7,
      routineEventSequences: new Set([oldSession.seq, oldTick.seq]),
    },
  };
  const { checkpoint, receipt } = prepareCompactionCheckpoint(events, scope, anchor);
  expect(() =>
    prepareCompactionCheckpoint(
      events,
      {
        ...scope,
        verifiedEvidence: {
          ...scope.verifiedEvidence,
          routineEventSequences: new Set([anchor.seq]),
        },
      },
      anchor,
    ),
  ).toThrow("checkpoint-selection-unqualified");
  const value: unknown = JSON.parse(canonicalJson(checkpoint));
  verifyCompactionSource(value, receipt, events, scope, anchor);
  return { checkpoint, legacy, oldSession, oldTick, proof: { receipt, value } };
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

function operationalState(store: Store) {
  return {
    closed: recipientMessages(store, RECIPIENT.role, ["handled", "superseded"]),
    open: recipientMessages(store, RECIPIENT.role, ["delivered", "retained", "sent"]),
    runner: store.index.rows("bus_events").toSorted((a, b) => Number(a.seq) - Number(b.seq)),
    sessions: store.index
      .rows("sessions")
      .toSorted((a, b) => String(a.role).localeCompare(String(b.role))),
    wakes: store.index
      .rows("wake_state")
      .toSorted((a, b) => String(a.role).localeCompare(String(b.role))),
  };
}

describe("qualified compacted store replay", () => {
  it("preserves projections, explicit expiry, exact deduplication and ordinary appends", () => {
    const source = Store.open(clockAt(CLOCK), MEMORY);
    try {
      const { legacy, oldSession, oldTick, proof } = fixture(source);
      const tail: StoredEvent[] = [];
      const projection = { ...journal(tail), checkpoint: proof };
      const store = Store.openFileProjection(clockAt(CLOCK), MEMORY, projection);
      try {
        expect(store.verify()).toEqual(source.verify());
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
        expect(messageStatus(store, ORIGINAL.id)).toEqual(unchanged);
        expect(messageStatus(store, ORIGINAL.id, true)).toEqual({
          ...unchanged,
          bodyExpired: true,
        });
        expect(messageWithBody(store, LEGACY, RECIPIENT.role)).toEqual({
          ...messageStatus(source, LEGACY),
          bodyExpired: true,
        });
        expect(messageWithBody(store, LEGACY_EMPTY, SENDER.role)).toHaveProperty("body", "");
        expect(messageWithBody(store, LEGACY_EMPTY, SENDER.role)).not.toHaveProperty("bodyExpired");
        expect(messageWithBody(store, OPEN, RECIPIENT.role)).toEqual(
          messageWithBody(source, OPEN, RECIPIENT.role),
        );

        const historyEntry = (id: string, includeBody = true) =>
          messageHistory(store, { includeBody }).find(
            ({ detail, kind }) => kind.startsWith("msg.") && detail.id === id,
          )?.detail;
        expect(historyEntry(ORIGINAL.id)).toHaveProperty("bodyExpired", true);
        expect(historyEntry(LEGACY)).toHaveProperty("bodyExpired", true);
        expect(historyEntry(ORIGINAL.id, false)).not.toHaveProperty("bodyExpired");
        expect(historyEntry(LEGACY_EMPTY)).toHaveProperty("body", "");

        const before = exportSince(source, SINCE);
        const after = exportSince(store, SINCE);
        expect(after.closes).toEqual(before.closes);
        expect(after.messages).toEqual(before.messages.filter(({ id }) => id !== ORIGINAL.id));
        const { body: exportedBody, ...expired } = before.messages.find(
          ({ id }) => id === ORIGINAL.id,
        )!;
        expect(exportedBody).toBe(ORIGINAL.body);
        expect(after.expiredMessages).toEqual([{ ...expired, bodyExpired: true }]);

        expect(
          sendMessage(store, SENDER, { ...ORIGINAL, links: [...ORIGINAL.links].reverse() }),
        ).toEqual({ duplicate: true, message: unchanged });
        expect(closeMessage(store, RECIPIENT, ORIGINAL.id, DISPOSITION).duplicate).toBe(true);
        expect(() => sendMessage(store, SENDER, { ...ORIGINAL, body: "Different text" })).toThrow(
          "id-conflict",
        );
        expect(tail).toEqual([]);
        const key = `msg.sent:${ORIGINAL.id}`;
        const full = source.eventByKey(key)!;
        const { body, ...metadata } = full.payload;
        expect(body).toBe(ORIGINAL.body);
        expect(store.eventByKey(key)).toEqual({ ...full, payload: metadata });

        const sent = { ...ORIGINAL, id: "00000000-0000-4000-8000-000000000030" };
        sendMessage(store, SENDER, sent);
        sendMessage(source, SENDER, sent);
        expect(tail).toEqual(source.events({ afterSeq: proof.receipt.head.seq }));
        const reopened = Store.openFileProjection(clockAt(CLOCK), MEMORY, projection);
        try {
          expect(reopened.rebuild()).toEqual(source.verify());
          expect(operationalState(reopened)).toEqual(operationalState(source));
          expect(messageStatus(reopened, ORIGINAL.id, true)).toHaveProperty("bodyExpired", true);
          expect(messageStatus(reopened, LEGACY_EMPTY, true)).toHaveProperty("body", "");
        } finally {
          reopened.close();
        }
      } finally {
        store.close();
      }
    } finally {
      source.close();
    }
  });

  it("replays historical unverified receipts and preserves the legacy decline close", () => {
    const source = Store.open(clockAt(CLOCK), MEMORY);
    try {
      const { oldSession, oldTick } = fixture(source);
      const anchor = source.events()[0]!;
      closeMessage(source, RECIPIENT, OPEN);
      const unbound = { nativeId: null, role: UNBOUND_MESSAGE_SENDER };
      const runnerLookalike = { nativeId: "unverified", role: RUNNER.role };
      const append = (id: string, body: string, actor: Actor = unbound) =>
        sendMessage(source, actor, { body, id, intent: "queue", to: RECIPIENT.role });
      const declined = append("pending-decline", "Decline fixture.").message;
      const approved = append("pending-approve", "Approve fixture.", runnerLookalike).message;
      const noReceipt = append("no-decision", "No legacy decision.", runnerLookalike).message;
      const generated = append("generated", "Runner fixture.", RUNNER).message;
      expect(approved).toMatchObject({ senderVerification: "unverified" });
      expect(generated).toMatchObject({ senderVerification: "verified" });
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
      const scope = {
        registeredGames: new Set(["sample-game"]),
        registeredRoles: new Set([SENDER.role, RUNNER.role, RECIPIENT.role]),
        registryRevision: 7,
        verifiedEvidence: {
          head: source.head(),
          messageIds: new Set([ORIGINAL.id, LEGACY]),
          registryRevision: 7,
          routineEventSequences: new Set([oldSession.seq, oldTick.seq]),
        },
      };
      const { checkpoint, receipt } = prepareCompactionCheckpoint(source.events(), scope, anchor);
      const tail: StoredEvent[] = [];
      const projection = { ...journal(tail), checkpoint: { receipt, value: checkpoint } };
      const reopened = Store.openFileProjection(clockAt(CLOCK), MEMORY, projection);
      try {
        expect(
          closeMessage(reopened, RECIPIENT, linked.id, { question: "q-linked" }).message.evidence,
        ).toEqual(["question:q-linked"]);
        expect(closeMessage(reopened, RECIPIENT, noReceipt.id)).toMatchObject({
          duplicate: false,
          message: { state: "handled", senderVerification: "unverified" },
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
          senderVerification: "unverified",
        });
      } finally {
        reopened.close();
      }
    } finally {
      source.close();
    }
  });

  it("requires a qualified receipt and rejects modified reduced events during verify and rebuild", () => {
    const source = Store.open(clockAt(CLOCK), MEMORY);
    try {
      const { checkpoint, oldSession, proof } = fixture(source);
      const prefix = checkpoint.entries.map(({ event }) => event);
      expect(() => Store.openFileProjection(TEST_CLOCK, MEMORY, journal(prefix))).toThrow(
        "chain-broken",
      );
      expect(() =>
        Store.openFileProjection(TEST_CLOCK, MEMORY, {
          ...journal([]),
          checkpoint: { ...proof, receipt: { ...proof.receipt, digest: "unqualified" } },
        }),
      ).toThrow("checkpoint-digest-mismatch");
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
