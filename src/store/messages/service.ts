// Store the message before attempting a wake. The sender is the calling session's role, the
// operator at a plain shell, an explicitly named `--from` sender, which need not be configured
// or registered, or a sender in another workspace; recipients act as their session.
import { randomUUID } from "node:crypto";

import { ELSEWHERE, isOneOff, unknownSession } from "../../core/address.ts";
import { keyedMessageId } from "../../core/ids.ts";
import type { Harness, Registry } from "../../registry/schema.ts";
import { sessionNamed, sessionsAt } from "../../registry/sessions.ts";
import { harnessSession, oneSession, registeredRecipient, senderAddress } from "../addresses.ts";
import { registry, type StoreServiceContext, withStore } from "../context.ts";
import { Store } from "../db.ts";
import type { ProjectionRow } from "../projectionIndex.ts";
import { identifyCaller, identifySession, OPERATOR_ACTOR } from "../sessions/identity.ts";
import { reachable, sessionStates } from "../sessions/running.ts";
import {
  type Actor,
  DetailedStoreError,
  ensure,
  type MessageLink,
  type MessageView,
  type MessageWakeView,
  ReasonedStoreError,
  reasonLine,
  StoreError,
} from "../types.ts";
import {
  closeMessage,
  type HistoryEntry,
  membersAt,
  messageHistory,
  messageRow,
  messageStatus,
  messageWithBody,
  offeredIds,
  type Origin,
  readersOf,
  sendersOf,
  sendMessage,
  takeMessages,
  waitingRows,
  type WriteResult,
} from "./messages.ts";
import { OPEN_MESSAGE_STATES } from "./states.ts";
import {
  firstWake,
  missedWake,
  retryWakeNeeded,
  wakeRecipient,
  type WakeResult,
  type WakeStatus,
} from "./wake.ts";
import { messageWake } from "./wakeEvidence.ts";

/** A send key: what makes a retried send the same message. */
export const MESSAGE_KEY = /^[A-Za-z0-9._:-]{1,256}$/;

/**
 * The sending actor. Without `from` it is the caller: the session or the operator. With
 * `from` it is the sender that address names (see `senderAddress`), carrying the session's native
 * ID only when the session is that role.
 */
function senderActor(context: StoreServiceContext, registered: Registry, from?: string): Actor {
  if (from === undefined) {
    return identifyCaller(registered, context.env, context.layout);
  }
  const address = senderAddress(context.layout, from, "sender-invalid");
  let caller: Actor | undefined;
  try {
    caller = identifyCaller(registered, context.env, context.layout);
  } catch (error) {
    if (!(error instanceof StoreError)) {
      throw error;
    }
  }
  return caller?.address === address && caller.conversation !== null
    ? caller
    : { address, conversation: null };
}

/**
 * Exactly one addressee: a role, an item of a role or one session, by name or by role and harness.
 */
export type Addressee =
  | { readonly to: string; readonly harness?: Harness }
  | { readonly address: string; readonly item: string }
  | { readonly session: string };

type SendRequest = Addressee & {
  readonly from?: string;
  /** A sender in another workspace: a session's role and root, or the operator, who has no root. */
  readonly elsewhere?: Origin | "operator";
  readonly key?: string;
  /** The ID of the message, for a sender that records it before the send. */
  readonly id?: string;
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

/** The role and the stored addressee fields of a send. */
function addressed(
  context: StoreServiceContext,
  registered: Registry,
  request: Addressee,
): Addressed {
  const { layout } = context;
  if ("session" in request) {
    const record = sessionNamed(registered, request.session);
    if (record === undefined) {
      throw new ReasonedStoreError("session-unknown", reasonLine(unknownSession(request.session)));
    }
    return { session: record.name, to: record.address };
  }
  if ("item" in request) {
    return { item: request.item, to: request.address };
  }
  const to = registeredRecipient(layout, request.to, "recipient-unknown");
  // An address of a one-off session ends with its session, and so do the messages to it.
  if (isOneOff(to)) {
    return { session: oneSession(registered, to, request.harness).name, to };
  }
  return request.harness === undefined
    ? { to }
    : { session: harnessSession(registered, to, request.harness).name, to };
}

/** Wake those who are offered the open messages ROWS, or `session` alone, as `wakeRecipient` does. */
async function wakeReaders(
  context: StoreServiceContext & { readonly store: Store },
  rows: readonly ProjectionRow[],
  session?: string,
): Promise<WakeResult> {
  const results: WakeResult[] = [];
  for (const address of new Set(rows.flatMap((row) => readersOf(context.store, row)))) {
    // eslint-disable-next-line no-await-in-loop
    results.push(await wakeRecipient(context, address, session));
  }
  return firstWake(results);
}

/**
 * Commit the message, then attempt its wakes. A repeated key from the same sender to the
 * same addressee returns the stored message without storing it again; it attempts a wake only
 * while the message is untaken and no wake covers it for the role's current sessions. A message
 * for information only attempts none.
 */
export async function storeSend(
  context: StoreServiceContext,
  request: SendRequest,
): Promise<SendOutput> {
  const registered = registry(context);
  const { elsewhere } = request;
  const target = addressed(context, registered, request);
  if (request.from !== undefined) {
    ensure(elsewhere === undefined, "sender-invalid");
    senderAddress(context.layout, request.from, "sender-invalid");
  }
  return withStore(context, async (store) => {
    const origin = typeof elsewhere === "object" ? elsewhere : undefined;
    const actor: Actor =
      elsewhere === undefined
        ? senderActor(context, registered, request.from)
        : origin === undefined
          ? OPERATOR_ACTOR
          : { address: ELSEWHERE, conversation: null };
    // A key is the sender's own: elsewhere it is keyed by the sender's root, none for the operator.
    const sender =
      elsewhere === undefined
        ? actor.address!
        : JSON.stringify(
            origin === undefined ? [null, actor.address] : [origin.root, origin.address],
          );
    const id =
      request.key === undefined
        ? (request.id ?? randomUUID())
        : keyedMessageId(sender, request.key);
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
      !sent.message.fyi && (!sent.duplicate || retryWakeNeeded(ports, id))
        ? (await wakeReaders(ports, [messageRow(store, id)!], target.session)).status
        : undefined;
    const message = messageStatus(store, id);
    const evidence = messageWake(store, id);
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

/**
 * Wake the running sessions of `address`, or `session` alone, for the messages that wait for them. One
 * that does not run, or has no connection to the wake service, gets them when it connects. With
 * `again`, also when an earlier wake covers them.
 */
export async function storeWakeWaiting(
  context: StoreServiceContext,
  { address, again, session }: { address: string; again?: boolean; session?: string },
): Promise<void> {
  const sessions = sessionsAt(registry(context), address).filter(
    ({ harness, name }) => harness !== "vibe" && (session === undefined || name === session),
  );
  if (![...(await sessionStates(context, sessions)).values()].some(reachable)) {
    return;
  }
  // Without a store no message waits.
  const existing = Store.readLayout(context.layout);
  existing?.close();
  if (existing !== null) {
    await withStore(context, (store) =>
      wakeRecipient({ ...context, store }, address, session, again),
    );
  }
}

export interface OwnerWake {
  readonly status: WakeStatus;
  /** When a direct wake could not surface the messages, the caller can pull them when safe. */
  readonly messagesPending?: { readonly count: number; readonly command: "msg list" };
}

/** Wake each session of `address` that has messages offered to it, as `wakeRecipient` does. */
export async function wakeOwner(
  context: StoreServiceContext,
  store: Store,
  address: string,
): Promise<OwnerWake> {
  const wake = await wakeRecipient({ ...context, store }, address);
  const deferred = wake.status !== "accepted" && wake.status !== "none";
  const count = deferred ? waitingRows(store, address, ["sent"]).length : 0;
  return {
    ...(count > 0 ? { messagesPending: { command: "msg list" as const, count } } : {}),
    status: wake.status,
  };
}

/** Wake the one-off SESSION at `address` for its message, and return why it may not see that, or null. */
export const wakeOneOff = (
  context: StoreServiceContext,
  { address, session }: { address: string; session: string },
): Promise<string | null> =>
  withStore(context, async (store) =>
    missedWake(await wakeRecipient({ ...context, store }, address, session)),
  );

/**
 * Wake whoever is offered the open messages to the item `item` now, which follow it. The change of hands
 * is committed, so an error fails nothing: the messages wait for the next read.
 */
export async function wakeForItem(context: StoreServiceContext, item: string): Promise<void> {
  try {
    await withStore(context, async (store) => {
      const open = waitingRows(store, null, OPEN_MESSAGE_STATES);
      await wakeReaders(
        { ...context, store },
        open.filter((row) => row.item === item && row.session == null),
      );
    });
  } catch {
    // See above.
  }
}

export interface MessageListOutput {
  readonly schema: 2;
  readonly address: string;
  readonly session: string;
  readonly messages: readonly MessageView[];
  readonly others: readonly MessageView[];
}

/**
 * Take the messages offered to the calling session, closing those for information only, and list
 * them beside the role's other open messages. With `peek` nothing is recorded.
 */
export async function storeMessageList(
  context: StoreServiceContext,
  options: { readonly peek?: boolean } = {},
): Promise<MessageListOutput> {
  const registered = registry(context);
  const actor = identifySession(registered, context.env, context.layout);
  const address = await membersAt(context, registered, actor.address, actor.session);
  return withStore(context, (store) => ({
    ...takeMessages(store, actor, address, options.peek === true),
    schema: 2 as const,
  }));
}

/**
 * The messages offered to `session` of `address` that wait for its next `msg list`, and the sender of
 * each.
 */
export async function storeWaiting(
  context: StoreServiceContext,
  session: { readonly address: string; readonly name: string },
): Promise<{ readonly ids: string[]; readonly senders: string[] }> {
  const members = await membersAt(context, registry(context), session.address, session.name);
  return withStore(
    context,
    (store) => {
      const ids = offeredIds(store, session.address, session.name, members);
      return { ids, senders: sendersOf(store, ids) };
    },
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
  readonly wake: MessageWakeView;
}> {
  return withStore(
    context,
    (store) => ({
      message: messageWithBody(store, id),
      schema: 1 as const,
      wake: messageWake(store, id),
    }),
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
 * of `roles`. `omitted` counts the older ones the limit left out.
 */
export async function storeHistory(
  context: StoreServiceContext,
  selection: {
    readonly roles?: readonly string[];
    readonly since?: string;
    readonly limit?: number;
  },
): Promise<{
  readonly schema: 2;
  readonly events: readonly HistoryEntry[];
  readonly omitted: number;
}> {
  return withStore(
    context,
    (store) => ({ ...messageHistory(store, selection), schema: 2 as const }),
    { existingOnly: true },
  );
}
