import { describe, expect, it } from "vitest";

import { clockAt } from "../../../core/testFixtures.ts";
import { MEMORY, Store } from "../../db.ts";
import { openQuestion, recordQuestionAnswer } from "../../decisions/questions.ts";
import { sha256 } from "../../eventCodec.ts";
import type { FileProjection } from "../../fileProjection.ts";
import {
  closeMessage,
  messageHistory,
  messageStatus,
  readInbox,
  sendMessage,
} from "../../messages/messages.ts";
import { type Actor, type StoredEvent, UNBOUND_MESSAGE_SENDER } from "../../types.ts";
import { prepareGenerationResetCheckpoint } from "./generationResetCheckpoint.ts";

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
