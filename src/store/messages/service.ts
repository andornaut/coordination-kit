// Store the original before attempting a wake. The sender is the session's binding, the operator
// at a plain shell, or an explicitly named `--from` sender, which need not be configured or
// registered; recipients act through their binding.
import { randomUUID } from "node:crypto";

import { isCanonicalUuid, NAMESPACE_URL, uuid5 } from "../../core/ids.ts";
import type { Registry } from "../../registry/schema.ts";
import { registeredRecipient, senderAddress } from "../addresses.ts";
import { registry, type StoreServiceContext, withStore } from "../context.ts";
import type { Store } from "../db.ts";
import {
  identifyCaller,
  identifyCallerOrTarget,
  identifySession,
  sessionOf,
} from "../sessions/identity.ts";
import {
  type Actor,
  type MessageLink,
  type MessageView,
  type MessageWakeView,
  StoreError,
  type WorkRef,
} from "../types.ts";
import {
  type CloseInput,
  closeMessage,
  type HistoryEntry,
  messageHistory,
  messageStatus,
  messageWithBody,
  peekInbox,
  readInbox,
  sendMessage,
  type TransferInput,
  transferMessage,
  type WriteResult,
} from "./messages.ts";
import { retryWakeNeeded, wakeRecipient, type WakeStatus } from "./wake.ts";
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
 * The sending actor. Without `from` it is the caller: the session's binding, a handoff's target
 * for its role, or the operator. With `from` it is the sender that address names (see
 * `senderAddress`), carrying the session's native ID only when the session is that role.
 */
function senderActor(
  context: StoreServiceContext,
  roles: Registry,
  store: Store,
  from?: string,
): Actor {
  if (from === undefined) {
    return identifyCallerOrTarget(roles, context.env, context.layout, store).actor;
  }
  const role = senderAddress(context.layout, from, "sender-invalid");
  let caller: Actor | undefined;
  try {
    caller = identifyCallerOrTarget(roles, context.env, context.layout, store).actor;
  } catch (error) {
    if (!(error instanceof StoreError)) {
      throw error;
    }
  }
  return caller?.role === role && caller.nativeId !== null ? caller : { nativeId: null, role };
}

interface SendRequest {
  readonly to: string;
  /** Resolve `--to APP` to the app's default role. */
  readonly defaultRole?: boolean;
  readonly from?: string;
  readonly key?: string;
  readonly body: string;
  readonly links?: readonly MessageLink[];
}

interface SendOutput {
  readonly schema: 1;
  readonly message: MessageView;
  readonly duplicate: boolean;
  readonly wake: { readonly status: WakeStatus; readonly evidence: MessageWakeView };
}

/**
 * Commit the original, then attempt one guarded recipient wake. A repeated key from the same
 * sender to the same recipient returns the stored original without storing it again; it attempts
 * the wake only while the original is unread and no wake covers it for the recipient's current
 * binding.
 */
export async function storeSend(
  context: StoreServiceContext,
  request: SendRequest,
): Promise<SendOutput> {
  const roles = registry(context);
  const to = registeredRecipient(context.layout, roles, request.to, "recipient-unregistered", {
    defaultRole: request.defaultRole === true,
  });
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
      to,
    });
    const ports = {
      env: context.env,
      layout: context.layout,
      store,
      ...(context.ports === undefined ? {} : { ports: context.ports }),
    };
    const attempt =
      !sent.duplicate || retryWakeNeeded(ports, to, id)
        ? await wakeRecipient(ports, to)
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
      wake: { evidence, status: attempt?.status ?? previous },
    };
  });
}

interface InboxOutput {
  readonly schema: 1;
  readonly role: string;
  readonly count: number;
  readonly messages: readonly MessageView[];
}

/** The session role's open messages (all of them with `all`), recording delivery. */
export async function storeInbox(
  context: StoreServiceContext,
  selection: { readonly all?: boolean },
): Promise<InboxOutput> {
  const actor = identifySession(registry(context), context.env, context.layout);
  return withStore(context, (store) =>
    store.transaction(() => {
      const inbox = readInbox(store, actor, selection);
      return {
        count: inbox.messages.length,
        messages: inbox.messages,
        role: inbox.role,
        schema: 1,
      };
    }),
  );
}

/**
 * The session role's messages as `msg inbox` lists them, recording nothing. A handoff's target may
 * peek at its role's inbox; only the role's bound session collects it.
 */
export async function storePeek(
  context: StoreServiceContext,
  selection: { readonly all?: boolean } = {},
): Promise<InboxOutput> {
  const roles = registry(context);
  if (sessionOf(context.env, context.layout) === null) {
    throw new StoreError("session-required");
  }
  return withStore(
    context,
    (store) => {
      const role = identifyCallerOrTarget(roles, context.env, context.layout, store).actor.role!;
      const { messages } = peekInbox(store, role, selection);
      return { count: messages.length, messages, role, schema: 1 as const };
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
    registeredRoles: new Set(Object.keys(roles.roles)),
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
