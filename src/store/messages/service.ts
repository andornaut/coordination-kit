// Store the message before attempting a wake. The sender is the calling session's crew, the
// operator at a plain shell, or an explicitly named `--from` sender, which need not be configured
// or registered; recipients act as their session.
import { randomUUID } from "node:crypto";

import { roleKeys } from "../../core/configuration/config.ts";
import { isCanonicalUuid, NAMESPACE_URL, uuid5 } from "../../core/ids.ts";
import { crewSessions, sessionNamed } from "../../registry/crews.ts";
import type { Registry } from "../../registry/schema.ts";
import { registeredRecipient, registeredRole, senderAddress } from "../addresses.ts";
import { registry, type StoreServiceContext, withStore } from "../context.ts";
import type { Store } from "../db.ts";
import { identifyCaller, identifySession, rootCaller } from "../sessions/identity.ts";
import { runningSessions } from "../sessions/running.ts";
import {
  type Actor,
  type MessageLink,
  type MessageView,
  type MessageWakeView,
  ReasonedStoreError,
  StoreError,
  type WorkRef,
} from "../types.ts";
import {
  type CloseInput,
  closeMessage,
  type HistoryEntry,
  itemAssignee,
  messageHistory,
  messageStatus,
  messageWithBody,
  sendMessage,
  takeInbox,
  type TransferInput,
  transferMessage,
  type WriteResult,
} from "./messages.ts";
import { retryWakeNeeded, type WakeAim, wakeRecipient, type WakeStatus } from "./wake.ts";
import { firstMessageWake, messageWake } from "./wakeEvidence.ts";

/** A send key: what makes a retried send the same message. */
export const MESSAGE_KEY = /^[A-Za-z0-9._:-]{1,256}$/;

/** The message ID a sender's key derives. */
export function keyedMessageId(sender: string, key: string): string {
  if (!MESSAGE_KEY.test(key)) {
    throw new StoreError("invalid-key");
  }
  return uuid5(NAMESPACE_URL, `coordination-kit:msg:${sender}:${key}`);
}

/**
 * The sending actor. Without `from` it is the caller: the session's binding or the operator. With
 * `from` it is the sender that address names (see `senderAddress`), carrying the session's native
 * ID only when the session is that role.
 */
function senderActor(
  context: StoreServiceContext,
  roles: Registry,
  store: Store,
  from?: string,
): Actor {
  if (from === undefined) {
    return identifyCaller(roles, context.env, context.layout);
  }
  const role = senderAddress(context.layout, from, "sender-invalid");
  let caller: Actor | undefined;
  try {
    caller = identifyCaller(roles, context.env, context.layout);
  } catch (error) {
    if (!(error instanceof StoreError)) {
      throw error;
    }
  }
  return caller?.role === role && caller.nativeId !== null ? caller : { nativeId: null, role };
}

/** Exactly one addressee: a crew, an item of a crew, one session, or every session of a crew. */
export type Addressee =
  | { readonly to: string; readonly defaultRole?: boolean }
  | { readonly crew: string; readonly item: string }
  | { readonly session: string }
  | { readonly broadcast: string };

type SendRequest = Addressee & {
  readonly from?: string;
  readonly key?: string;
  readonly body: string;
  readonly links?: readonly MessageLink[];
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
  readonly broadcast?: readonly string[];
}

/** The crew and the stored addressee fields of a send. */
function addressed(context: StoreServiceContext, roles: Registry, request: Addressee): Addressed {
  const { layout } = context;
  if ("session" in request) {
    rootCaller(layout, identifyCaller(roles, context.env, layout));
    const record = sessionNamed(roles, request.session);
    if (record === undefined) {
      throw new ReasonedStoreError("session-unknown", request.session);
    }
    return { session: record.name, to: record.crew };
  }
  if ("broadcast" in request) {
    const to = registeredRole(layout, request.broadcast, "recipient-unregistered");
    const broadcast = crewSessions(roles, to).map(({ name }) => name);
    if (broadcast.length === 0) {
      throw new ReasonedStoreError("crew-empty", to);
    }
    return { broadcast, to };
  }
  if ("item" in request) {
    return { item: request.item, to: request.crew };
  }
  return {
    to: registeredRecipient(layout, request.to, "recipient-unregistered", {
      defaultRole: request.defaultRole === true,
    }),
  };
}

/** The wakes a message needs: one per broadcast recipient, else one aimed at its addressee. */
function wakeAims(store: Store, target: Addressed): WakeAim[] {
  if (target.broadcast !== undefined) {
    return target.broadcast.map((session) => ({ session }));
  }
  if (target.session !== undefined) {
    return [{ session: target.session }];
  }
  return [target.item === undefined ? {} : { prefer: itemAssignee(store, target.item) }];
}

/**
 * Commit the message, then attempt its guarded wakes. A repeated key from the same sender to the
 * same addressee returns the stored message without storing it again; it attempts a wake only
 * while the message is untaken and no wake covers it for the crew's current sessions.
 */
export async function storeSend(
  context: StoreServiceContext,
  request: SendRequest,
): Promise<SendOutput> {
  const roles = registry(context);
  const target = addressed(context, roles, request);
  if (request.from !== undefined) {
    senderAddress(context.layout, request.from, "sender-invalid");
  }
  if (request.key !== undefined) {
    keyedMessageId("", request.key);
  }
  return withStore(context, async (store) => {
    const actor = senderActor(context, roles, store, request.from);
    const id = request.key === undefined ? randomUUID() : keyedMessageId(actor.role!, request.key);
    const sent = sendMessage(store, actor, {
      body: request.body,
      id,
      links: request.links ?? [],
      ...target,
    });
    const ports = {
      env: context.env,
      layout: context.layout,
      store,
      ...(context.ports === undefined ? {} : { ports: context.ports }),
    };
    let attempt: WakeStatus | undefined;
    if (!sent.duplicate || retryWakeNeeded(ports, target.to, id)) {
      for (const aim of wakeAims(store, target)) {
        // Each broadcast recipient is woken in turn; the first accepted wake is reported.
        // eslint-disable-next-line no-await-in-loop
        const { status } = await wakeRecipient(ports, target.to, aim);
        attempt = attempt === "accepted" ? attempt : status;
      }
    }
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

interface InboxOutput {
  readonly schema: 1;
  readonly crew: string;
  readonly session: string;
  readonly count: number;
  readonly messages: readonly MessageView[];
  readonly others: readonly MessageView[];
  readonly next: string | null;
}

/**
 * Take the messages offered to the calling session and list them beside the crew's other open
 * messages. With `peek` nothing is recorded.
 */
export async function storeInbox(
  context: StoreServiceContext,
  options: { readonly peek?: boolean } = {},
): Promise<InboxOutput> {
  const roles = registry(context);
  const actor = identifySession(roles, context.env, context.layout);
  const sessions = crewSessions(roles, actor.role);
  const running = await runningSessions(context, sessions);
  // The caller runs this command.
  running.set(actor.session, true);
  const crew = { running, sessions: sessions.map(({ name }) => name) };
  return withStore(context, (store) => {
    const inbox = takeInbox(store, actor, crew, options.peek === true);
    const [first] = inbox.messages;
    return {
      count: inbox.messages.length,
      ...inbox,
      next:
        first === undefined
          ? null
          : inbox.messages.length === 1
            ? `msg close ${first.id}`
            : `${inbox.messages.length} messages; msg close ${first.id}`,
      schema: 1 as const,
    };
  });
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
  if (!isCanonicalUuid(id)) {
    throw new StoreError("invalid-id");
  }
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

interface WriteOutput {
  readonly schema: 1;
  readonly message: MessageView;
  readonly duplicate: boolean;
}

/** Close one message, or several superseded by the same successor, in one transaction. */
export async function storeClose(
  context: StoreServiceContext,
  id: string,
  input: CloseInput,
  additional: readonly string[] = [],
): Promise<WriteOutput | { readonly schema: 1; readonly results: readonly WriteResult[] }> {
  const actor = identifyCaller(registry(context), context.env, context.layout);
  return withStore(context, (store) =>
    store.transaction(() => {
      if (additional.length === 0) {
        return { ...closeMessage(store, actor, id, input), schema: 1 as const };
      }
      const originals = [id, ...additional];
      if (input.supersededBy === undefined || new Set(originals).size !== originals.length) {
        throw new StoreError("invalid-supersession-batch");
      }
      return {
        results: originals.map((original) => closeMessage(store, actor, original, input)),
        schema: 1 as const,
      };
    }),
  );
}

export async function storeTransfer(
  context: StoreServiceContext,
  workTarget: (ref: WorkRef) => { owner: string; ref: WorkRef },
  id: string,
  input: TransferInput,
): Promise<WriteOutput> {
  const roles = registry(context);
  const actor = identifyCaller(roles, context.env, context.layout);
  const authority = {
    registeredRoles: new Set(roleKeys(context.layout.config)),
    workOwner: workTarget,
  };
  return withStore(context, (store) => ({
    ...transferMessage(store, actor, authority, id, input),
    schema: 1 as const,
  }));
}

/** Message events in seq order, metadata only, optionally touching one of `roles`. */
export async function storeHistory(
  context: StoreServiceContext,
  selection: {
    readonly roles?: readonly string[];
    readonly since?: string;
    readonly limit?: number;
  },
): Promise<{ readonly schema: 1; readonly events: readonly HistoryEntry[] }> {
  return withStore(
    context,
    (store) => ({ events: messageHistory(store, selection), schema: 1 as const }),
    { existingOnly: true },
  );
}
