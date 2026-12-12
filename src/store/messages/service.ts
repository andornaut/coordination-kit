// Store the original before attempting a wake. Recipient actions use the exact binding.
import { randomUUID } from "node:crypto";

import { roleKeys } from "../../core/configuration/layout.ts";
import { systemGit } from "../../core/git.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { resolveRole } from "../../registry/resolve.ts";
import type { Registry } from "../../registry/schema.ts";
import { registry, type StoreServiceContext, withStore } from "../context.ts";
import { Store } from "../db.ts";
import { type CallerOptions, resolveCaller } from "../sessions/identity.ts";
import {
  type Actor,
  type MessageIntent,
  type MessageLink,
  type MessageView,
  type MessageWakeView,
  StoreError,
  UNBOUND_MESSAGE_SENDER,
  type UnreadMessage,
  type WorkRef,
} from "../types.ts";
import type { MessageDecisionInput } from "./decisions.ts";
import {
  type CloseInput,
  closeMessage,
  decideMessage,
  type ExportResult,
  exportSince,
  type HistoryEntry,
  MESSAGE_ID,
  messageHistory,
  messageStatus,
  messageWithBody,
  readInbox,
  retainMessage,
  sendMessage,
  type TransferInput,
  transferMessage,
  type WriteResult,
} from "./messages.ts";
import { wakeRecipient, type WakeStatus } from "./wake.ts";
import { firstMessageWake, messageWake, unreadMessages } from "./wakeEvidence.ts";

function caller(
  context: StoreServiceContext,
  options: CallerOptions,
): Actor & { readonly role: string } {
  return resolveCaller(registry(context), context.env, options);
}

function registered(roles: Registry, role: string, code: string): string {
  try {
    return resolveRole(roles, role);
  } catch {
    throw new StoreError(code);
  }
}

interface MessageCallerOptions extends CallerOptions {
  readonly role?: string;
}

type AddressedActor = Actor & { readonly role: string };

function messageActor(
  context: StoreServiceContext,
  roles: Registry,
  options: MessageCallerOptions,
  fallback?: "sender",
): AddressedActor;
function messageActor(
  context: StoreServiceContext,
  roles: Registry,
  options: MessageCallerOptions,
  fallback: "viewer",
): AddressedActor | undefined;
function messageActor(
  context: StoreServiceContext,
  roles: Registry,
  options: MessageCallerOptions,
  fallback?: "sender" | "viewer",
): AddressedActor | undefined {
  let role = options.role;
  if (role === undefined && options.nativeId === undefined && options.worker === undefined) {
    const local = systemGit(context.env)(context.layout.root, [
      "config",
      "--local",
      "--get",
      "--default",
      ":",
      "coordination-kit.role",
    ]).replace(/\n$/, "");
    const configured = roleKeys(context.layout.config);
    role = local === ":" ? (configured.length === 1 ? configured[0] : undefined) : local;
  }
  if (role !== undefined) {
    return { nativeId: null, role: registered(roles, role, "message-role-unregistered") };
  }
  try {
    return resolveCaller(roles, context.env, options);
  } catch (error) {
    if (
      (fallback === "sender" ||
        (fallback === "viewer" &&
          options.nativeId === undefined &&
          options.worker === undefined)) &&
      error instanceof StoreError &&
      (error.code === "caller-unbound" || error.code === "caller-unidentified")
    ) {
      return fallback === "sender" ? { nativeId: null, role: UNBOUND_MESSAGE_SENDER } : undefined;
    }
    throw error;
  }
}

interface SendRequest {
  readonly to: string;
  readonly body: string;
  readonly intent?: MessageIntent;
  readonly id?: string;
  readonly links?: readonly MessageLink[];
}

interface SendOutput {
  readonly schema: 1;
  readonly message: MessageView;
  readonly duplicate: boolean;
  readonly wake: { readonly status: WakeStatus; readonly evidence: MessageWakeView };
}

/** Commit the original, then attempt one guarded recipient wake. Repeating it is read-only. */
export async function storeSend(
  context: StoreServiceContext,
  options: MessageCallerOptions,
  request: SendRequest,
): Promise<SendOutput> {
  const roles = registry(context);
  const actor = messageActor(context, roles, options, "sender");
  const to = registered(roles, request.to, "recipient-unregistered");
  const id = request.id ?? randomUUID();
  if (!isCanonicalUuid(id)) {
    throw new StoreError("invalid-id");
  }
  return withStore(context, async (store) => {
    const sent = sendMessage(store, actor, {
      body: request.body,
      id,
      intent: request.intent ?? "queue",
      links: request.links ?? [],
      to,
    });
    const ports = {
      env: context.env,
      layout: context.layout,
      store,
      ...(context.ports === undefined ? {} : { ports: context.ports }),
    };
    const attempt = sent.duplicate ? undefined : await wakeRecipient(ports, to);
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
  readonly delivered: number;
  readonly count: number;
  readonly messages: readonly MessageView[];
}

export async function storeInbox(
  context: StoreServiceContext,
  options: MessageCallerOptions,
  selection: { readonly all?: boolean; readonly includeBody?: boolean },
): Promise<InboxOutput> {
  const actor = messageActor(context, registry(context), options);
  return withStore(context, (store) =>
    store.transaction(() => {
      const inbox = readInbox(store, actor, selection);
      return {
        count: inbox.messages.length,
        delivered: inbox.delivered,
        messages: inbox.messages,
        role: inbox.role,
        schema: 1,
      };
    }),
  );
}

export async function storeInboxPeek(
  context: StoreServiceContext,
  options: MessageCallerOptions,
): Promise<{
  readonly schema: 1;
  readonly role: string;
  readonly count: number;
  readonly unread: readonly UnreadMessage[];
}> {
  const { role } = messageActor(context, registry(context), options);
  return withStore(
    context,
    (store) => {
      const unread = unreadMessages(store, role);
      return { count: unread.length, role, schema: 1 as const, unread };
    },
    { createMissing: false },
  );
}

interface WriteOutput {
  readonly schema: 1;
  readonly message: MessageView;
  readonly duplicate: boolean;
}

export async function storeDone(
  context: StoreServiceContext,
  options: MessageCallerOptions,
  id: string,
  input: CloseInput,
  additional: readonly string[] = [],
): Promise<WriteOutput | { readonly schema: 1; readonly results: readonly WriteResult[] }> {
  const actor = messageActor(context, registry(context), options);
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
  options: MessageCallerOptions,
  workOwner: (roles: Registry, ref: WorkRef) => string,
  id: string,
  input: TransferInput,
): Promise<WriteOutput> {
  const roles = registry(context);
  const actor = messageActor(context, roles, options);
  const authority = {
    registeredRoles: new Set(Object.keys(roles.roles)),
    workOwner: (ref: WorkRef) => workOwner(roles, ref),
  };
  return withStore(context, (store) => ({
    ...transferMessage(store, actor, authority, id, input),
    schema: 1 as const,
  }));
}

export async function storeMessageDecide(
  context: StoreServiceContext,
  options: CallerOptions,
  id: string,
  input: MessageDecisionInput,
): Promise<WriteOutput> {
  const actor = caller(context, options);
  return withStore(context, (store) => ({
    ...decideMessage(store, actor, id, input),
    schema: 1 as const,
  }));
}

export async function storeRetain(
  context: StoreServiceContext,
  options: MessageCallerOptions,
  id: string,
  input: {
    readonly reason: string;
    readonly nextBoundary: string;
    readonly owner?: string;
    readonly evidence?: readonly string[];
  },
): Promise<WriteOutput> {
  const roles = registry(context);
  const actor = messageActor(context, roles, options);
  const owner = registered(roles, input.owner ?? actor.role, "owner-unregistered");
  return withStore(context, (store) =>
    store.transaction(() => {
      const result = retainMessage(store, actor, id, { ...input, owner });
      return { ...result, schema: 1 as const };
    }),
  );
}

export async function storeStatus(
  context: StoreServiceContext,
  id: string,
  bodyCaller?: MessageCallerOptions,
): Promise<{
  readonly schema: 1;
  readonly message: MessageView;
  readonly firstWake: Omit<MessageWakeView, "nextAction"> | null;
  readonly wake: MessageWakeView;
}> {
  const viewer =
    bodyCaller === undefined
      ? undefined
      : (messageActor(context, registry(context), bodyCaller, "viewer")?.role ?? null);
  if (!MESSAGE_ID.test(id)) {
    throw new StoreError("invalid-id");
  }
  const store = Store.readLayout(context, context.layout);
  if (store === null) {
    throw new StoreError("missing");
  }
  try {
    const message =
      viewer === undefined ? messageStatus(store, id) : messageWithBody(store, id, viewer);
    return {
      firstWake: firstMessageWake(store, id, message.to),
      message,
      schema: 1,
      wake: messageWake(store, id, message.to, message.state),
    };
  } finally {
    store.close();
  }
}

/**
 * Message events, with original bodies when requested.
 */
export async function storeHistory(
  context: StoreServiceContext,
  selection: {
    readonly role?: string;
    readonly since?: string;
    readonly limit?: number;
    readonly includeBody?: boolean;
  },
): Promise<{ readonly schema: 1; readonly events: readonly HistoryEntry[] }> {
  return withStore(
    context,
    (store) => ({
      events: messageHistory(store, {
        ...(selection.limit === undefined ? {} : { limit: selection.limit }),
        ...(selection.role === undefined ? {} : { role: selection.role }),
        ...(selection.since === undefined ? {} : { since: selection.since }),
        includeBody: selection.includeBody === true,
      }),
      schema: 1 as const,
    }),
    { createMissing: false },
  );
}

export async function storeExport(
  context: StoreServiceContext,
  since: string,
): Promise<{ readonly schema: 1 } & ExportResult> {
  return withStore(context, (store) => ({ ...exportSince(store, since), schema: 1 as const }), {
    createMissing: false,
  });
}
