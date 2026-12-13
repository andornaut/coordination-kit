// Store the original before attempting a wake. Recipient actions use the exact binding.
import { randomUUID } from "node:crypto";

import { roleKeys } from "../../core/configuration/layout.ts";
import { systemGit } from "../../core/git.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { resolveRole } from "../../registry/resolve.ts";
import type { Registry } from "../../registry/schema.ts";
import {
  optionalRegistry,
  registry,
  roleAddress,
  roleFilter,
  type StoreServiceContext,
  withStore,
} from "../context.ts";
import type { Store } from "../db.ts";
import { type CallerOptions, resolveCaller } from "../sessions/identity.ts";
import {
  type Actor,
  ensure,
  type MessageIntent,
  type MessageLink,
  type MessageView,
  type MessageWakeView,
  StoreError,
  UNBOUND_MESSAGE_SENDER,
  type UnreadMessage,
  type WorkRef,
} from "../types.ts";
import { activeClaudeChannel } from "./claudeChannel.ts";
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
  if (context.generation) {
    const native = context.generation.native?.caller;
    ensure(
      native &&
        (!options.nativeId || options.nativeId === native.conversation) &&
        options.worker === undefined,
      "native-caller",
    );
  }
  return resolveCaller(registry(context), context.env, options);
}

function registered(roles: Registry, role: string, code: string): string {
  try {
    return resolveRole(roles, role);
  } catch {
    throw new StoreError(code);
  }
}

function addressed(
  context: StoreServiceContext,
  roles: Registry,
  name: string,
  code: string,
): string {
  if (context.generation) {
    return context.generation.identity.storedRole(name);
  }
  try {
    return roleAddress(context, roles).storedRole(name);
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
  const native = context.generation?.native;
  if (native && options.nativeId !== undefined) {
    ensure(options.nativeId === native.caller?.conversation, "native-caller");
  }
  if (native?.caller && options.role === undefined) {
    ensure(options.worker === undefined, "native-caller");
    return resolveCaller(roles, context.env, options);
  }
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
    // Configuration keys are stored IDs. Explicit and repository defaults are public names.
    if (local === ":" && configured.length === 1) {
      return {
        nativeId: null,
        role: registered(roles, configured[0]!, "message-role-unregistered"),
      };
    }
    if (local !== ":") {
      role = local;
    }
  }
  if (role !== undefined) {
    const stored = addressed(context, roles, role, "message-role-unregistered");
    return { nativeId: null, role: registered(roles, stored, "message-role-unregistered") };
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
  const { publicName } = roleAddress(context, roles);
  const generation = context.generation;
  if (generation) {
    ensure(request.id !== undefined, "message-id-required");
    ensure(
      generation.native?.recipient?.role === request.to &&
        (generation.native.claude ||
          (generation.native.recipient.harness === "codex" && generation.native.connect)),
      "native-recipient",
    );
    ensure(options.worker === undefined, "native-caller");
  }
  const to = registered(
    roles,
    addressed(context, roles, request.to, "recipient-unregistered"),
    "recipient-unregistered",
  );
  const id = request.id ?? randomUUID();
  if (!isCanonicalUuid(id)) {
    throw new StoreError("invalid-id");
  }
  return withStore(context, async (store) => {
    if (generation?.native?.claude && !store.event(`msg.sent:${id}`)) {
      activeClaudeChannel(generation.native);
    }
    const sent = sendMessage(store, actor, {
      body: request.body,
      id,
      intent: request.intent ?? "queue",
      links: request.links ?? [],
      to,
    });
    const ports = {
      ...(generation ? { generation } : {}),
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
      message: displayMessage(publicName, message),
      schema: 1,
      wake: { evidence: displayWake(publicName, evidence), status: attempt?.status ?? previous },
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
  const roles = registry(context);
  const actor = messageActor(context, roles, options);
  const publicName = roleAddress(context, roles).publicName;
  return withStore(context, (store) =>
    store.transaction(() => {
      const inbox = readInbox(store, actor, selection);
      return {
        count: inbox.messages.length,
        delivered: inbox.delivered,
        messages: inbox.messages.map((message) => displayMessage(publicName, message)),
        role: publicName(inbox.role),
        schema: 1,
      };
    }),
  );
}

// Project only typed endpoints after looking up message and wake evidence by stored ID.
type PublicName = (role: string) => string;

function statusPublicName(context: StoreServiceContext): PublicName {
  const roles = optionalRegistry(context);
  return roles ? roleAddress(context, roles).publicName : (role) => role;
}

function displayWake<T extends Omit<MessageWakeView, "nextAction">>(
  publicName: PublicName,
  value: T,
): T {
  const { blocker } = value;
  if (!blocker || blocker.owner === null) {
    return value;
  }
  return {
    ...value,
    blocker: {
      ...blocker,
      ...(blocker.kind === "registry" ? { id: publicName(blocker.id) } : {}),
      owner: publicName(blocker.owner),
    },
  };
}
function displayMessage(publicName: PublicName, message: MessageView): MessageView {
  const { retention, transfer } = message;
  return {
    ...message,
    from: publicName(message.from),
    retention: retention && { ...retention, owner: publicName(retention.owner) },
    to: publicName(message.to),
    ...(transfer ? { transfer: { ...transfer, owner: publicName(transfer.owner) } } : {}),
  };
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
  const roles = registry(context);
  const { role } = messageActor(context, roles, options);
  const { publicName } = roleAddress(context, roles);
  return withStore(
    context,
    (store) => {
      const unread = unreadMessages(store, role);
      return {
        count: unread.length,
        role: publicName(role),
        schema: 1 as const,
        unread: unread.map((row) => ({
          ...row,
          from: publicName(row.from),
          to: publicName(row.to),
          wake: displayWake(publicName, row.wake),
        })),
      };
    },
    { createMissing: false },
  );
}

interface WriteOutput {
  readonly schema: 1;
  readonly message: MessageView;
  readonly duplicate: boolean;
}

function displayWrite(publicName: PublicName, result: WriteResult) {
  return { ...result, message: displayMessage(publicName, result.message) };
}
export async function storeDone(
  context: StoreServiceContext,
  options: MessageCallerOptions,
  id: string,
  input: CloseInput,
  additional: readonly string[] = [],
): Promise<WriteOutput | { readonly schema: 1; readonly results: readonly WriteResult[] }> {
  const roles = registry(context);
  const { publicName } = roleAddress(context, roles);
  const actor = messageActor(context, roles, options);
  return withStore(context, (store) =>
    store.transaction(() => {
      if (additional.length === 0) {
        return {
          ...displayWrite(publicName, closeMessage(store, actor, id, input)),
          schema: 1 as const,
        };
      }
      const originals = [id, ...additional];
      if (input.supersededBy === undefined || new Set(originals).size !== originals.length) {
        throw new StoreError("invalid-supersession-batch");
      }
      return {
        results: originals.map((original) =>
          displayWrite(publicName, closeMessage(store, actor, original, input)),
        ),
        schema: 1 as const,
      };
    }),
  );
}

export async function storeTransfer(
  context: StoreServiceContext,
  options: MessageCallerOptions,
  workTarget: (store: Store, roles: Registry, ref: WorkRef) => { owner: string; ref: WorkRef },
  id: string,
  input: TransferInput,
): Promise<WriteOutput> {
  const roles = registry(context);
  if (context.generation && options.nativeId !== undefined) {
    ensure(context.generation.native?.caller?.conversation === options.nativeId, "native-caller");
  }
  const actor = messageActor(context, roles, options);
  const { publicName } = roleAddress(context, roles);
  const authority = {
    registeredRoles: new Set(Object.keys(roles.roles)),
    workOwner: (ref: WorkRef, store: Store) => workTarget(store, roles, ref),
  };
  return withStore(context, (store) => ({
    ...displayWrite(publicName, transferMessage(store, actor, authority, id, input)),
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
  const { publicName } = roleAddress(context, registry(context));
  return withStore(context, (store) => ({
    ...displayWrite(publicName, decideMessage(store, actor, id, input)),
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
  const { publicName } = roleAddress(context, roles);
  const owner = registered(
    roles,
    input.owner === undefined
      ? actor.role
      : addressed(context, roles, input.owner, "owner-unregistered"),
    "owner-unregistered",
  );
  return withStore(context, (store) =>
    store.transaction(() => {
      const result = retainMessage(store, actor, id, { ...input, owner });
      return { ...displayWrite(publicName, result), schema: 1 as const };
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
  if (context.generation && bodyCaller !== undefined) {
    throw new StoreError("cutover-command-unsupported");
  }
  const publicName = statusPublicName(context);
  const viewer =
    bodyCaller === undefined
      ? undefined
      : (messageActor(context, registry(context), bodyCaller, "viewer")?.role ?? null);
  if (!MESSAGE_ID.test(id)) {
    throw new StoreError("invalid-id");
  }
  return withStore(
    context,
    (store) => {
      const message =
        viewer === undefined ? messageStatus(store, id) : messageWithBody(store, id, viewer);
      const first = firstMessageWake(store, id, message.to);
      return {
        firstWake: first && displayWake(publicName, first),
        message: displayMessage(publicName, message),
        schema: 1 as const,
        wake: displayWake(publicName, messageWake(store, id, message.to, message.state)),
      };
    },
    { createMissing: false },
  );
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
  const filter = roleFilter(context, selection);
  return withStore(
    context,
    (store) => ({
      events: messageHistory(store, {
        ...(selection.limit === undefined ? {} : { limit: selection.limit }),
        ...(filter.role === undefined ? {} : { role: filter.role }),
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
