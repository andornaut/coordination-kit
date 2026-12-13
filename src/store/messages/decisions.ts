// Read historical msg.decision receipts. New decisions use the question lifecycle.
import { isCanonicalUuid } from "../../core/ids.ts";
import type { Store } from "../db.ts";
import { sha256 } from "../eventCodec.ts";
import { DELIVERY_KIT_ROLE } from "../sessions/identity.ts";
import { type MessageDecision, ROLE, type StoredEvent } from "../types.ts";

type Reader = Pick<Store, "event">;

interface Original {
  readonly id: string;
  readonly to: string;
  readonly from: string;
  readonly bodySha256: string;
  readonly sentSeq: number;
  readonly open: boolean;
}

const DECISION_KIND = "msg.decision";
const promptKey = (id: string) => `msg.decision.prompt:${id}`;
const answerKey = (id: string) => `msg.decision.answer:${id}`;

export function verifiedSenderEvent(event: StoredEvent | undefined, sender: string): boolean {
  return (
    event?.kind === "msg.sent" &&
    event.actor.role === sender &&
    ROLE.test(sender) &&
    (isCanonicalUuid(event.actor.nativeId) ||
      (sender === DELIVERY_KIT_ROLE &&
        event.actor.nativeId === null &&
        event.actor.worker === undefined))
  );
}

export function verifiedSender(store: Pick<Store, "eventAt">, original: Original): boolean {
  return verifiedSenderEvent(store.eventAt(original.sentSeq), original.from);
}

function decisionId(original: Original): string {
  return `q-msg-${sha256(`${original.id}:${original.bodySha256}`)}`;
}

function receipt(store: Reader, original: Original, key: string) {
  const event = store.event(key);
  return event?.kind === DECISION_KIND &&
    event.actor.role === original.to &&
    event.actor.worker === undefined &&
    isCanonicalUuid(event.actor.nativeId) &&
    event.payload.id === original.id &&
    event.payload.bodySha256 === original.bodySha256 &&
    event.payload.promptId === decisionId(original)
    ? event.payload
    : undefined;
}

export function messageDecision(
  store: Reader,
  original: Original,
  includeEvidence: boolean,
): MessageDecision | undefined {
  const id = decisionId(original);
  const prompt = receipt(store, original, promptKey(original.id));
  const display = typeof prompt?.promptRef === "string" ? "attested" : "unknown";
  const base = {
    display,
    id,
    ...(includeEvidence && display === "attested"
      ? { promptRef: prompt!.promptRef as string }
      : {}),
  } as const;
  if (display === "attested") {
    const answer = receipt(store, original, answerKey(original.id));
    if (
      (answer?.status === "approved" || answer?.status === "declined") &&
      typeof answer.userReply === "string" &&
      (answer.status === "declined" || typeof answer.scope === "string")
    ) {
      return {
        ...base,
        status: answer.status,
        ...(includeEvidence ? { userReply: answer.userReply } : {}),
        ...(includeEvidence && typeof answer.scope === "string" ? { scope: answer.scope } : {}),
      };
    }
  }
  return original.open ? { ...base, status: "pending" } : undefined;
}
