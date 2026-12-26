// Store the message before attempting a wake. The sender is the calling session's crew, the
// operator at a plain shell, an explicitly named `--from` sender, which need not be configured
// or registered, or a sender in another workspace; recipients act as their session.
import { randomUUID } from "node:crypto";

import { ELSEWHERE } from "../../core/address.ts";
import { NAMESPACE_URL, uuid5 } from "../../core/ids.ts";
import { sessionNamed } from "../../registry/crews.ts";
import type { Harness, Registry } from "../../registry/schema.ts";
import { harnessSession, registeredRecipient, senderAddress } from "../addresses.ts";
import { registry, type StoreServiceContext, withStore } from "../context.ts";
import type { Store } from "../db.ts";
import { identifyCaller, identifySession, OPERATOR_ACTOR } from "../sessions/identity.ts";
import {
  type Actor,
  DetailedStoreError,
  ensure,
  type MessageLink,
  type MessageView,
  type MessageWakeView,
  ReasonedStoreError,
  StoreError,
} from "../types.ts";
import {
  closeMessage,
  crewState,
  type HistoryEntry,
  messageHistory,
  messageStatus,
  messageWithBody,
  offeredIds,
  type Origin,
  sendersOf,
  sendMessage,
  takeInbox,
  waitingRows,
  type WriteResult,
} from "./messages.ts";
import { retryWakeNeeded, wakeRecipient, type WakeStatus } from "./wake.ts";
import { firstMessageWake, messageWake } from "./wakeEvidence.ts";

/** A send key: what makes a retried send the same message. */
export const MESSAGE_KEY = /^[A-Za-z0-9._:-]{1,256}$/;

/** The message ID a sender's key derives. */
export function keyedMessageId(sender: string, key: string): string {
  return uuid5(NAMESPACE_URL, `coordination-kit:msg:${sender}:${key}`);
}

/**
 * The sending actor. Without `from` it is the caller: the session or the operator. With
 * `from` it is the sender that address names (see `senderAddress`), carrying the session's native
 * ID only when the session is that crew.
 */
function senderActor(context: StoreServiceContext, crews: Registry, from?: string): Actor {
  if (from === undefined) {
    return identifyCaller(crews, context.env, context.layout);
  }
  const crew = senderAddress(context.layout, from, "sender-invalid");
  let caller: Actor | undefined;
  try {
    caller = identifyCaller(crews, context.env, context.layout);
  } catch (error) {
    if (!(error instanceof StoreError)) {
      throw error;
    }
  }
  return caller?.crew === crew && caller.conversation !== null
    ? caller
    : { conversation: null, crew };
}

/** Exactly one addressee: a crew, an item of a crew or one session, by name or by crew and harness. */
export type Addressee =
  | { readonly to: string; readonly harness?: Harness }
  | { readonly crew: string; readonly item: string }
  | { readonly session: string };

type SendRequest = Addressee & {
  readonly from?: string;
  /** A sender in another workspace: a session's crew and root, or the operator, who has no root. */
  readonly elsewhere?: Origin | "operator";
  readonly key?: string;
  readonly body: string;
  readonly links?: readonly MessageLink[];
  readonly fyi?: boolean;
};

interface SendOutput {
  readonly schema: 1;
  readonly message: MessageView;
  readonly duplicate: boolean;
  readonly wake: { readonly status: WakeStatus; readonly evidence: MessageWakeView };
}

interface Addressed {
  readonly to: string;
  readonly session?: string;
  readonly item?: string;
}

/** The crew and the stored addressee fields of a send. */
function addressed(context: StoreServiceContext, crews: Registry, request: Addressee): Addressed {
  const { layout } = context;
  if ("session" in request) {
    const record = sessionNamed(crews, request.session);
    if (record === undefined) {
      throw new ReasonedStoreError("session-unknown", request.session);
    }
    return { session: record.name, to: record.crew };
  }
  if ("item" in request) {
    return { item: request.item, to: request.crew };
  }
  const to = registeredRecipient(layout, request.to, "recipient-unknown");
  return request.harness === undefined
    ? { to }
    : { session: harnessSession(crews, to, request.harness).name, to };
}

/**
 * Commit the message, then attempt its wakes. A repeated key from the same sender to the
 * same addressee returns the stored message without storing it again; it attempts a wake only
 * while the message is untaken and no wake covers it for the crew's current sessions. A message
 * for information only attempts none.
 */
export async function storeSend(
  context: StoreServiceContext,
  request: SendRequest,
): Promise<SendOutput> {
  const crews = registry(context);
  const { elsewhere } = request;
  const target = addressed(context, crews, request);
  if (request.from !== undefined) {
    ensure(elsewhere === undefined, "sender-invalid");
    senderAddress(context.layout, request.from, "sender-invalid");
  }
  return withStore(context, async (store) => {
    const origin = typeof elsewhere === "object" ? elsewhere : undefined;
    const actor: Actor =
      elsewhere === undefined
        ? senderActor(context, crews, request.from)
        : origin === undefined
          ? OPERATOR_ACTOR
          : { conversation: null, crew: ELSEWHERE };
    // A key is the sender's own: elsewhere it is keyed by the sender's root, none for the operator.
    const sender =
      elsewhere === undefined
        ? actor.crew!
        : JSON.stringify(origin === undefined ? [null, actor.crew] : [origin.root, origin.crew]);
    const id = request.key === undefined ? randomUUID() : keyedMessageId(sender, request.key);
    const sent = sendMessage(store, actor, {
      body: request.body,
      fyi: request.fyi === true,
      id,
      links: request.links ?? [],
      ...target,
      ...(origin === undefined ? {} : { origin }),
    });
    const ports = { ...context, store };
    const attempt =
      !sent.message.fyi && (!sent.duplicate || retryWakeNeeded(ports, target.to, id))
        ? (await wakeRecipient(ports, target.to, target.session)).status
        : undefined;
    const message = messageStatus(store, id);
    const evidence = messageWake(store, id, message.to, message.state);
    const previous: WakeStatus =
      message.state !== "sent"
        ? "none"
        : evidence.outcome === "accepted"
          ? "coalesced"
          : evidence.outcome === "unknown"
            ? "none"
            : evidence.outcome;
    return {
      duplicate: sent.duplicate,
      message,
      schema: 1,
      wake: { evidence, status: attempt ?? previous },
    };
  });
}

export interface OwnerWake {
  readonly status: WakeStatus;
  /** When a direct wake could not surface the messages, the caller can pull them when safe. */
  readonly inboxPending?: { readonly count: number; readonly command: "msg inbox" };
}

/** Wake each session of `crew` that has messages offered to it, as `wakeRecipient` does. */
export async function wakeOwner(
  context: StoreServiceContext,
  store: Store,
  crew: string,
): Promise<OwnerWake> {
  const wake = await wakeRecipient({ ...context, store }, crew);
  const deferred = wake.status !== "accepted" && wake.status !== "none";
  const count = deferred ? waitingRows(store, crew, ["sent"]).length : 0;
  return {
    ...(count > 0 ? { inboxPending: { command: "msg inbox" as const, count } } : {}),
    status: wake.status,
  };
}

export interface InboxOutput {
  readonly schema: 1;
  readonly crew: string;
  readonly session: string;
  readonly count: number;
  readonly messages: readonly MessageView[];
  readonly others: readonly MessageView[];
  readonly next: string | null;
}

/**
 * Take the messages offered to the calling session, closing those for information only, and list
 * them beside the crew's other open messages. With `peek` nothing is recorded.
 */
export async function storeInbox(
  context: StoreServiceContext,
  options: { readonly peek?: boolean } = {},
): Promise<InboxOutput> {
  const crews = registry(context);
  const actor = identifySession(crews, context.env, context.layout);
  const crew = await crewState(context, crews, actor.crew, actor.session);
  return withStore(context, (store) => {
    const inbox = takeInbox(store, actor, crew, options.peek === true);
    const handle = inbox.messages.filter(({ fyi }) => !fyi);
    const [first] = handle;
    return {
      count: inbox.messages.length,
      ...inbox,
      next:
        first === undefined
          ? null
          : handle.length === 1
            ? `msg close ${first.id}`
            : `${handle.length} messages; msg close ${first.id}`,
      schema: 1 as const,
    };
  });
}

/** The sender of each message offered to `session` of `crew` that waits for its next inbox read. */
export async function storeWaiting(
  context: StoreServiceContext,
  session: { readonly crew: string; readonly name: string },
): Promise<string[]> {
  const members = await crewState(context, registry(context), session.crew, session.name);
  return withStore(
    context,
    (store) => sendersOf(store, offeredIds(store, session.crew, session.name, members)),
    { existingOnly: true },
  );
}

/**
 * One exact message with its body and its wake diagnostics, for any caller, recording nothing.
 */
export async function storePeekMessage(
  context: StoreServiceContext,
  id: string,
): Promise<{
  readonly schema: 1;
  readonly message: MessageView;
  readonly firstWake: Omit<MessageWakeView, "nextAction"> | null;
  readonly wake: MessageWakeView;
}> {
  return withStore(
    context,
    (store) => {
      const message = messageWithBody(store, id);
      return {
        firstWake: firstMessageWake(store, id, message.to),
        message,
        schema: 1 as const,
        wake: messageWake(store, id, message.to, message.state),
      };
    },
    { existingOnly: true },
  );
}

/** One result for one message, else `results` in the order given. */
export type CloseOutput = { readonly schema: 1 } & (
  WriteResult | { readonly results: readonly WriteResult[] }
);

/**
 * Close every message in one transaction: all close or none does. An ID given
 * twice counts once. A refusal of several names the message that failed as `id`.
 */
export async function storeClose(
  context: StoreServiceContext,
  ids: readonly string[],
): Promise<CloseOutput> {
  const actor = identifyCaller(registry(context), context.env, context.layout);
  return withStore(context, (store) =>
    store.transaction(() => {
      const unique = [...new Set(ids)];
      const results = unique.map((id) => {
        try {
          return closeMessage(store, actor, id);
        } catch (error) {
          const reason = error instanceof ReasonedStoreError ? error.reason : "";
          // A reason that is the ID already names the message.
          if (unique.length === 1 || !(error instanceof StoreError) || reason === id) {
            throw error;
          }
          throw new DetailedStoreError(error.code, reason, { id });
        }
      });
      return { ...(results.length === 1 ? results[0]! : { results }), schema: 1 as const };
    }),
  );
}

/**
 * The newest message events within the limit, in seq order, metadata only, optionally touching one
 * of `crews`. `omitted` counts the older ones the limit left out.
 */
export async function storeHistory(
  context: StoreServiceContext,
  selection: {
    readonly crews?: readonly string[];
    readonly since?: string;
    readonly limit?: number;
  },
): Promise<{
  readonly schema: 1;
  readonly events: readonly HistoryEntry[];
  readonly omitted: number;
}> {
  return withStore(
    context,
    (store) => ({ ...messageHistory(store, selection), schema: 1 as const }),
    { existingOnly: true },
  );
}
