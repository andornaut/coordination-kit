// A durable send may wake its recipient with a fixed inbox notice. One adapter per harness
// delivers the wake to the role's current binding: Claude through the role's wake file, which its
// channel announces, and Codex through one guarded control-socket queue add.
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import { channelServerStale } from "../../adapters/claude/channelStatus.ts";
import {
  WAKE_TEXT_FORMAT,
  WAKE_TEXT_FORMATS,
  wakeText,
  type WakeTextFormat,
  writeWakeFile,
} from "../../adapters/claude/wakeFile.ts";
import {
  queueEntries,
  type QueueEntry,
  QueueInventoryError,
} from "../../adapters/codex/inventory.ts";
import {
  type CodexQueueProof,
  codexQueueTransport,
  inputUnavailable,
  type QueueClearance,
  queueTextSha256,
  type TransportReceipt,
} from "../../adapters/codex/queue.ts";
import {
  connectControl,
  NativeConnectionError,
  NativeTimeout,
  type RpcClient,
  RpcError,
} from "../../adapters/codex/rpc.ts";
import { standaloneWakeBinding, ThreadInventoryError } from "../../adapters/codex/wakeBinding.ts";
import {
  ControlSocketPathError,
  resolveCodexControlSocket,
} from "../../adapters/shared/endpoints.ts";
import { type Layout, projectApp } from "../../core/configuration/layout.ts";
import { withWorkspaceWake, workspaceWakePaused } from "../../core/configuration/workspaceWake.ts";
import { isRecord } from "../../core/encoding/pyjson.ts";
import { JsonFileError } from "../../core/files/durable.ts";
import { LockBusy } from "../../core/files/lock.ts";
import { GitError, systemGit } from "../../core/git.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { resolveConversation, resolveHarness } from "../../registry/resolve.ts";
import type { Harness } from "../../registry/schema.ts";
import {
  readRegistry,
  RegistryInvalid,
  RegistryMissing,
  RegistryRoleUnconfigured,
  RevisionConflict,
  updateRegistry,
} from "../../registry/store.ts";
import { roleWorkingDirectory } from "../../registry/worktree.ts";
import type { Store } from "../db.ts";
import { questionHoldGuard } from "../decisions/questions.ts";
import {
  blockerPayload,
  safeWakeBlocker,
  safeWakeReason,
  storedWakeBlocker,
} from "../projections/messageWake.ts";
import {
  type Actor,
  ensure,
  ROLE,
  type StoredEvent,
  StoreError,
  type WakeBlocker,
  type WakeGuard,
  type WakeOutcome,
} from "../types.ts";
import { codexReceiptDirectory, removeCompletedCodexReceipt } from "./codexReceipts.ts";
import { codexWakeProof } from "./codexWakeProof.ts";
import { messageRows } from "./messages.ts";
import { reportWakeFailures } from "./recovery.ts";
import { coalescedMessages } from "./wakeEvidence.ts";
import { isCurrentWorkAction } from "./workActions.ts";

/**
 * The store question and hold check, run after the registry checks. The default,
 * `questionHoldGuard`, blocks pending questions and holds on the recipient role or its app.
 */
export type StoreWakeGuard = (store: Store, role: string, harness?: Harness | null) => WakeGuard;

/** A guard that passes every recipient, for callers that check questions and holds themselves. */
export const NO_STORE_GUARD: StoreWakeGuard = () => ({ status: "clear" });

export interface WakePorts {
  /** The Codex control connection; defaults to the resolved control socket. */
  readonly connect?: () => Promise<RpcClient>;
  /** Defaults to `questionHoldGuard`. */
  readonly storeGuard?: StoreWakeGuard;
}

export interface WakeContext {
  readonly layout: Layout;
  readonly env: NodeJS.ProcessEnv;
  readonly store: Store;
  readonly ports?: WakePorts;
}

export type WakeStatus = WakeOutcome | "coalesced" | "none";

export interface WakeResult {
  readonly status: WakeStatus;
  readonly wake?: string;
  readonly reason?: string;
}

interface Target {
  readonly revision: number;
  readonly harness: Harness;
  readonly conversation: string;
}

interface WakeClaim {
  readonly count: number;
  readonly target: Target;
}

interface Delivery {
  readonly codexReceipt?: CodexQueueProof;
  readonly outcome: WakeOutcome;
  readonly detail: string | null;
  readonly blocker: WakeBlocker | null;
}

/**
 * Delivers one claimed wake to the role's current binding on one harness. An adapter sets
 * `attempt.sending` before anything may reach the harness, so an error raised earlier is a plain
 * failure rather than an unknown outcome.
 */
type WakeAdapter = (
  context: WakeContext,
  role: string,
  target: Target,
  wake: { readonly id: string; readonly count: number },
  attempt: { sending: boolean },
) => Promise<Delivery>;

/**
 * A claim with no completion after this long belongs to a process that stopped between claim and
 * completion: a send gives up within seconds (each Codex connection has a 15-second deadline).
 */
export const ABANDONED_CLAIM_MS = 10 * 60_000;

/** The recipient's current binding, or the registry reason no wake may go to it. */
function wakeTarget(
  context: WakeContext,
  role: string,
): Target | { readonly reason: string; readonly harness: Harness | null } {
  try {
    const registry = readRegistry(context.layout);
    const record = registry.roles[role];
    if (record === undefined) {
      return { harness: null, reason: "recipient-unregistered" };
    }
    const harness = resolveHarness(registry, role);
    if (
      record.ownership !== "active" ||
      record.phase === "held" ||
      record.phase === "source-held"
    ) {
      return { harness, reason: "recipient-held" };
    }
    const conversation = resolveConversation(registry, role);
    return conversation === null
      ? { harness, reason: "recipient-unbound" }
      : {
          conversation,
          harness,
          revision: registry.revision,
        };
  } catch (error) {
    return { harness: null, reason: registryWakeReason(error) };
  }
}

/**
 * The wake reason of a registry that could not be read: the refusal code a command would report.
 * Any other error propagates.
 */
function registryWakeReason(error: unknown): string {
  if (error instanceof RegistryMissing) {
    return "registry-missing";
  }
  if (error instanceof RegistryInvalid) {
    return "registry-invalid";
  }
  if (error instanceof RegistryRoleUnconfigured) {
    return "registry-role-unconfigured";
  }
  if (error instanceof JsonFileError) {
    return "registry-unavailable";
  }
  throw error;
}

/** An operating-system failure, such as a missing path or a refused socket. */
function systemError(error: unknown): boolean {
  return error instanceof Error && typeof (error as NodeJS.ErrnoException).syscall === "string";
}

/**
 * The wake reason of a failed native exchange: an invalid control socket path, or a connection,
 * deadline, refusal or inventory failure that leaves the binding unverified. Any other error
 * propagates.
 */
function nativeWakeReason(error: unknown): string {
  if (error instanceof ControlSocketPathError) {
    return "codex-control-socket-invalid";
  }
  if (
    error instanceof NativeConnectionError ||
    error instanceof NativeTimeout ||
    error instanceof RpcError ||
    error instanceof QueueInventoryError ||
    error instanceof ThreadInventoryError ||
    systemError(error)
  ) {
    return "codex-inventory-unverified";
  }
  throw error;
}

function sameTarget(context: WakeContext, role: string, target: Target): boolean {
  const current = wakeTarget(context, role);
  return (
    "conversation" in current &&
    current.conversation === target.conversation &&
    current.harness === target.harness
  );
}

const WORKSPACE_WAKE_PAUSED = "workspace-wake-paused";

function checkStoreGuard(context: WakeContext, role: string, harness: Harness): WakeGuard {
  if (workspaceWakePaused(context.layout)) {
    return { reason: WORKSPACE_WAKE_PAUSED, status: "blocked" };
  }
  context.store.refresh();
  return (context.ports?.storeGuard ?? questionHoldGuard)(context.store, role, harness);
}

const SYSTEM: Actor = { nativeId: null, role: null };

/** Keep expired work notices and older automatic review snapshots readable in the inbox. */
function actionableUnread(store: Store, role: string | null) {
  const unread = messageRows(store, role, ["sent"]).filter((row) =>
    isCurrentWorkAction(store, row),
  );
  const systemIds = new Set(
    unread.filter(({ from_role }) => from_role === "delivery-kit").map(({ id }) => id),
  );
  if (systemIds.size === 0) {
    return unread;
  }
  const passive = new Set(
    store.index
      .rows("review_briefs")
      .filter(
        ({ message_id, seq }) =>
          systemIds.has(message_id) && store.eventAt(Number(seq))?.payload.eventDriven !== true,
      )
      .map(({ message_id }) => message_id),
  );
  return unread.filter(({ id }) => !passive.has(id));
}

function undeliveredIds(store: Store, role: string): string[] {
  return actionableUnread(store, role).map(({ id }) => id as string);
}

/** One recipient's wake state: pending since a send, and the outstanding wake if any. */
export function wakeState(
  store: Store,
  role: string,
): { readonly pending: boolean; readonly outstanding: string | null } {
  const row = store.index.get("wake_state", [role]);
  return { outstanding: (row?.outstanding as string | null) ?? null, pending: row?.pending === 1 };
}

function outstandingWake(store: Store, role: string, target: Target | null) {
  const id = wakeState(store, role).outstanding;
  if (id === null) {
    return null;
  }
  const current = store.index.get("wakes", [id]);
  if (
    current?.role !== role ||
    (target !== null &&
      (current.harness !== target.harness || current.conversation !== target.conversation))
  ) {
    return null;
  }
  return { id, seq: Number(current.seq) };
}

/** The guard reason of a Claude wake whose channel server runs code no longer installed. */
export const CHANNEL_SERVER_STALE = "channel-server-stale";

const claudeWake: WakeAdapter = (context, role, target, wake) => {
  const guard = checkStoreGuard(context, role, target.harness);
  if (guard.status !== "clear") {
    return Promise.resolve({
      blocker: safeWakeBlocker(guard.blocker, role, guard.blocker?.owner),
      detail: safeWakeReason(guard.reason, "store-guard"),
      outcome: "guarded",
    });
  }
  if (channelServerStale(context.layout, role)) {
    // Its server would run code the installed package no longer has, so the wake waits for a
    // reconnected or restarted session rather than standing as an accepted wake it may drop.
    return Promise.resolve({ blocker: null, detail: CHANNEL_SERVER_STALE, outcome: "guarded" });
  }
  writeWakeFile(context.layout, { count: wake.count, role });
  return Promise.resolve({ blocker: null, detail: null, outcome: "accepted" });
};

function codexOutcome(receipt: TransportReceipt): WakeOutcome {
  switch (receipt.status) {
    case "accepted":
      return "accepted";
    case "blocked":
      return "guarded";
    case "ambiguous":
    case "queued":
      return "ambiguous";
    default:
      return "failed";
  }
}

function wakeConnection(context: WakeContext): Promise<RpcClient> {
  return (
    context.ports?.connect?.() ??
    connectControl(performance.now() + 15_000, resolveCodexControlSocket({ env: context.env }).path)
  );
}

// Historical neutral claims must keep their original bytes even when the default changes.
function neutralWakeText(role: string): string {
  return `Coordination Kit notice for ${role}: run coordination-kit inbox`;
}
/** Addressed formats keep a renamed role's historical notice text, one per action format. */
const ADDRESSED_WAKE: Readonly<Record<string, WakeTextFormat>> = {
  "action-address-v1": "action-v1",
  "action-address-v2": "action-v2",
};
const LEGACY_QUEUED_WAKE = /^\d+ new messages for ([^ :]+): run coordination-kit inbox$/;

/** A claim pins the text used to bind native queue entries and definitive receipts. */
export function claimedCodexWakeText(event: StoredEvent | undefined): string {
  if (
    event?.kind !== "wake.claimed" ||
    event.actor.role !== null ||
    event.actor.nativeId !== null ||
    event.actor.worker !== undefined
  ) {
    throw new StoreError("wake-claim-unavailable");
  }
  const { count, harness, role, textFormat, wake } = event.payload;
  if (
    harness !== "codex" ||
    !isCanonicalUuid(wake) ||
    event.key !== `wake.claimed:${wake}` ||
    typeof role !== "string" ||
    !ROLE.test(role)
  ) {
    throw new StoreError("wake-claim-unavailable");
  }
  const { noticeRole } = event.payload;
  const addressed =
    typeof textFormat === "string" && Object.hasOwn(ADDRESSED_WAKE, textFormat)
      ? ADDRESSED_WAKE[textFormat]
      : undefined;
  if (
    addressed !== undefined &&
    typeof noticeRole === "string" &&
    ROLE.test(noticeRole) &&
    noticeRole !== role
  ) {
    return wakeText(noticeRole, addressed);
  }
  ensure(noticeRole === undefined, "wake-claim-unavailable");
  if ((WAKE_TEXT_FORMATS as readonly unknown[]).includes(textFormat)) {
    return wakeText(role, textFormat as WakeTextFormat);
  }
  if (textFormat === "neutral") {
    return neutralWakeText(role);
  }
  if (
    textFormat === undefined &&
    typeof count === "number" &&
    Number.isSafeInteger(count) &&
    count > 0
  ) {
    return `${count} new messages for ${role}: run coordination-kit inbox`;
  }
  throw new StoreError("wake-claim-unavailable");
}

function queuedWake(entry: QueueEntry, role: string): boolean {
  return entry.input.some(
    (item) =>
      isRecord(item) &&
      item.type === "text" &&
      typeof item.text === "string" &&
      (WAKE_TEXT_FORMATS.some((format) => item.text === wakeText(role, format)) ||
        item.text === neutralWakeText(role) ||
        LEGACY_QUEUED_WAKE.exec(item.text)?.[1] === role),
  );
}

/** A matching notice and proof unavailable both withhold a new wake for different reasons. */
async function noticeQueueGuard(
  client: RpcClient,
  recipient: string,
  role: string,
): Promise<WakeGuard> {
  try {
    const entries = await queueEntries(client, recipient, 10);
    const queued = entries.some((entry) => queuedWake(entry, role));
    return queued
      ? { reason: "native-notice-already-queued", status: "blocked" }
      : { status: "clear" };
  } catch (error) {
    const reason =
      error instanceof QueueInventoryError
        ? error.reason
        : error instanceof NativeTimeout
          ? "timeout"
          : error instanceof RpcError
            ? "refused"
            : "unverified";
    return { reason: `native-notice-queue-${reason}`, status: "blocked" };
  }
}

const codexWake: WakeAdapter = async (context, role, target, wake, attempt) => {
  const { layout } = context;
  const recipient = target.conversation;
  let refused: WakeGuard | undefined;
  const locallyClear = (): boolean => {
    if (!sameTarget(context, role, target)) {
      refused = {
        blocker: { id: role, kind: "registry", owner: role },
        reason: "recipient-binding-changed",
        status: "blocked",
      };
      return false;
    }
    const guard = checkStoreGuard(context, role, target.harness);
    refused = guard.status === "blocked" ? guard : undefined;
    return refused === undefined;
  };
  const transport = codexQueueTransport({
    canConnect: locallyClear,
    connect: () => wakeConnection(context),
    guards: {
      beforeAdd: async (client): Promise<QueueClearance> => {
        if (!locallyClear()) {
          return { status: "blocked" };
        }
        const diagnostic = await inputUnavailable(client, recipient);
        if (diagnostic !== null) {
          return { diagnostic, status: "blocked" };
        }
        const queue = await noticeQueueGuard(client, recipient, role);
        if (queue.status === "blocked") {
          refused = queue;
          return { status: "blocked" };
        }
        return { status: locallyClear() ? "clear" : "blocked" };
      },
    },
    readTerminalProof: (id) => {
      context.store.refresh();
      const event = context.store.event(`wake.completed:${id}`);
      const proof = codexWakeProof(event);
      if (proof === undefined && event !== undefined) {
        throw new StoreError("wake-proof-unavailable");
      }
      return proof;
    },
  });
  const claim = context.store.event(`wake.claimed:${wake.id}`);
  if (claim?.payload.conversation !== recipient || claim.payload.role !== role) {
    throw new StoreError("wake-claim-unavailable");
  }
  const text = claimedCodexWakeText(claim);
  attempt.sending = true;
  const receipt = await transport.send(join(codexReceiptDirectory(layout), `${wake.id}.json`), {
    recipient,
    requestId: wake.id,
    text,
  });
  const outcome = codexOutcome(receipt);
  let codexReceipt: CodexQueueProof | undefined;
  const { queueId, receiptSha256, status } = receipt;
  if (receiptSha256 !== undefined) {
    const binding = { receiptSha256, recipient, textSha256: queueTextSha256(text) };
    if (status === "accepted" && queueId !== undefined) {
      codexReceipt = { ...binding, queueId, status };
    } else if (status === "rejected" || status === "unsupported") {
      codexReceipt = { ...binding, status };
    }
  }
  return {
    ...(codexReceipt === undefined ? {} : { codexReceipt }),
    blocker: safeWakeBlocker(refused?.blocker, role),
    detail:
      outcome === "accepted"
        ? null
        : safeWakeReason(
            refused?.reason ?? receipt.diagnostic?.category,
            `transport-${receipt.status}`,
          ),
    outcome,
  };
};

const ADAPTERS: Readonly<Record<Harness, WakeAdapter>> = { claude: claudeWake, codex: codexWake };

// Native reads run outside both writer locks. Apply their result only to the original
// pending wake under the journal writer, taking the registry lock without waiting.
type BindingCheck =
  | { reason: string }
  | {
      initial: Target;
      conversation: string;
      pending: string[];
      outstanding: string | null;
    };

async function checkStandaloneBinding(
  context: WakeContext,
  role: string,
  initial: Target,
): Promise<BindingCheck> {
  const { layout, store } = context;
  store.refresh();
  const { outstanding, pending: needed } = wakeState(store, role);
  const pending = undeliveredIds(store, role);
  if (!needed || !pending.length) {
    return { reason: "recipient-wake-changed" };
  }
  const guard = checkStoreGuard(context, role, "codex");
  if (guard.status !== "clear") {
    return { conversation: initial.conversation, initial, outstanding, pending };
  }
  let registry;
  try {
    registry = readRegistry(layout);
  } catch (error) {
    return { reason: registryWakeReason(error) };
  }
  if (initial.revision !== registry.revision) {
    return { reason: "recipient-binding-changed" };
  }
  let client: RpcClient;
  try {
    client = await wakeConnection(context);
  } catch (error) {
    return { reason: nativeWakeReason(error) };
  }
  try {
    let cwd: string;
    try {
      const root = realpathSync(layout.root);
      cwd = roleWorkingDirectory(systemGit(context.env), root, layout.config, role);
      if (resolve(root, registry.host.root) !== root || realpathSync(cwd) !== cwd) {
        return { reason: "codex-project-unverified" };
      }
    } catch (error) {
      if (error instanceof GitError || systemError(error)) {
        return { reason: "codex-project-unverified" };
      }
      throw error;
    }
    const result = await standaloneWakeBinding(
      client,
      { cwd, project: registry.host.nativeProjectId },
      initial.conversation,
    );
    if ("reason" in result) {
      return { reason: result.reason };
    }
    const { conversation } = result;
    if (conversation !== initial.conversation) {
      if (
        Object.values(registry.roles).some((entry) =>
          Object.values(entry.conversations).includes(conversation),
        )
      ) {
        return { reason: "codex-replacement-already-bound" };
      }
      const queue = await noticeQueueGuard(client, conversation, role);
      if (queue.status === "blocked") {
        return { reason: queue.reason ?? "native-notice-queue-unverified" };
      }
    }
    return { conversation, initial, outstanding, pending };
  } catch (error) {
    return { reason: nativeWakeReason(error) };
  } finally {
    client.close();
  }
}

function applyBinding(
  context: WakeContext,
  role: string,
  current: ReturnType<typeof wakeTarget>,
  messages: string[],
  check: BindingCheck | undefined,
): ReturnType<typeof wakeTarget> {
  const { layout, store } = context;
  const blocked = (reason: string) => ({ harness: "codex" as const, reason });
  if (!check) {
    return current;
  }
  if ("reason" in check) {
    return blocked(check.reason);
  }
  const { conversation, initial, outstanding, pending } = check;
  if (
    !("conversation" in current) ||
    current.revision !== initial.revision ||
    current.conversation !== initial.conversation ||
    current.harness !== "codex"
  ) {
    return blocked("recipient-binding-changed");
  }
  if (conversation === initial.conversation) {
    return current;
  }
  if (
    wakeState(store, role).outstanding !== outstanding ||
    messages.length !== pending.length ||
    pending.some((id, i) => messages[i] !== id)
  ) {
    return blocked("recipient-wake-changed");
  }
  const guard = checkStoreGuard(context, role, "codex");
  if (guard.status !== "clear") {
    return blocked(guard.reason ?? "store-guard");
  }
  try {
    const updated = withWorkspaceWake(layout, () =>
      updateRegistry(
        () => new Date(store.now()),
        layout,
        initial.revision,
        (draft) => {
          draft.roles[role]!.conversations.codex = conversation;
        },
        { timeoutSeconds: 0 },
      ),
    );
    return updated
      ? { ...current, conversation, revision: updated.revision }
      : blocked(WORKSPACE_WAKE_PAUSED);
  } catch (error) {
    return blocked(
      error instanceof RevisionConflict || error instanceof LockBusy
        ? "codex-replacement-write-conflict"
        : registryWakeReason(error),
    );
  }
}

/**
 * Whether a repeated send of the stored original `id` should attempt a wake: the original is
 * still unread and no wake, outstanding or completed, covers it for the recipient's current
 * binding. A guarded wake records no binding, so it covers the original whatever the binding. A
 * first attempt that threw before recording anything leaves the retry to wake under the same
 * guards as a first send.
 */
export function retryWakeNeeded(context: WakeContext, role: string, id: string): boolean {
  const { store } = context;
  const message = store.index.get("messages", [id]);
  if (message?.state !== "sent" || message.to_role !== role) {
    return false;
  }
  const target = wakeTarget(context, role);
  if (!("conversation" in target)) {
    return true;
  }
  return !store.index.rows("message_wakes").some((link) => {
    if (link.message_id !== id) {
      return false;
    }
    const wake = store.index.get("wakes", [link.wake_id as string]);
    return (
      wake?.role === role &&
      (wake.conversation == null ||
        (wake.harness === target.harness && wake.conversation === target.conversation))
    );
  });
}

/**
 * Attempt at most one wake for `role`, after the caller's send has committed. Nothing is sent
 * when no messages need a wake, when a prior wake for the same binding remains outstanding and
 * covers every sender of the later originals, or when a guard refuses the operation.
 */
export async function wakeRecipient(context: WakeContext, role: string): Promise<WakeResult> {
  const { store } = context;
  const wake = randomUUID();
  const initial = projectApp(context.layout) !== null ? wakeTarget(context, role) : undefined;
  const check =
    initial?.harness === "codex" && "conversation" in initial
      ? await checkStandaloneBinding(context, role, initial)
      : undefined;
  const claim = store.transaction<(WakeResult & { reported?: string | null }) | WakeClaim>(() => {
    const state = wakeState(store, role);
    const messages = undeliveredIds(store, role);
    const count = messages.length;
    if (!state.pending || count === 0) {
      return { status: "none" };
    }
    const current = wakeTarget(context, role);
    const target = applyBinding(context, role, current, messages, check);
    let outstanding =
      check && "reason" in target
        ? null
        : outstandingWake(store, role, "conversation" in target ? target : null);
    if (outstanding !== null && abandonedClaim(store, outstanding.id)) {
      // The claiming process stopped before completing: end its claim as failed and wake again.
      store.append({
        actor: SYSTEM,
        key: `wake.completed:${outstanding.id}`,
        kind: "wake.completed",
        payload: {
          blocker: null,
          detail: "wake-claim-abandoned",
          outcome: "failed",
          role,
          wake: outstanding.id,
        },
      });
      outstanding = null;
    }
    if (
      outstanding !== null &&
      (newSender(store, role, outstanding) ||
        (target.harness === "claude" && channelServerStale(context.layout, role)))
    ) {
      // An accepted wake may never have reached the conversation: a sender it does not cover, or
      // a channel server left running older code, wakes the recipient again rather than waiting
      // behind it.
      outstanding = null;
    }
    if (outstanding !== null) {
      const later = coalescedMessages(store, role, outstanding.id, outstanding.seq);
      const last = later.at(-1);
      if (last !== undefined) {
        store.append({
          actor: SYSTEM,
          key: `wake.coalesced:${outstanding.id}:${last}`,
          kind: "wake.coalesced",
          payload: { messages: later, role, wake: outstanding.id },
        });
      }
      return { status: "coalesced", wake: outstanding.id };
    }
    const guard: WakeGuard =
      "reason" in target
        ? {
            blocker: { id: role, kind: "registry", owner: role },
            reason: target.reason,
            status: "blocked",
          }
        : checkStoreGuard(context, role, target.harness);
    if (guard.status !== "clear" || "reason" in target) {
      const reason = safeWakeReason(guard.reason, "store-guard");
      store.append({
        actor: SYSTEM,
        key: `wake.guarded:${wake}`,
        kind: "wake.guarded",
        payload: {
          blocker: blockerPayload(storedWakeBlocker(store.index, guard.blocker, role)),
          count,
          harness: target.harness,
          messages,
          reason,
          role,
          wake,
        },
      });
      return {
        reason,
        reported: reportWakeFailures(store, context.layout, role),
        status: "guarded",
        wake,
      };
    }
    store.append({
      actor: SYSTEM,
      key: `wake.claimed:${wake}`,
      kind: "wake.claimed",
      payload: {
        conversation: target.conversation,
        count,
        harness: target.harness,
        messages,
        role,
        ...(target.harness === "codex" ? { textFormat: WAKE_TEXT_FORMAT } : {}),
        wake,
      },
    });
    return { count, target };
  });
  if ("status" in claim) {
    const { reported, ...result } = claim;
    await wakeCoordinator(context, reported);
    return result;
  }
  const { target } = claim;
  const attempt = { sending: false };
  let delivery: Delivery;
  try {
    const attempted = await withWorkspaceWake(context.layout, () =>
      ADAPTERS[target.harness](context, role, target, { count: claim.count, id: wake }, attempt),
    );
    delivery = attempted ?? { blocker: null, detail: WORKSPACE_WAKE_PAUSED, outcome: "guarded" };
  } catch (error) {
    delivery = {
      blocker: null,
      detail: wakeErrorReason(error),
      outcome: target.harness === "codex" && attempt.sending ? "ambiguous" : "failed",
    };
  }
  const reported = store.transaction(() => {
    store.append({
      actor: SYSTEM,
      key: `wake.completed:${wake}`,
      kind: "wake.completed",
      payload: {
        blocker: blockerPayload(storedWakeBlocker(store.index, delivery.blocker, role)),
        ...(delivery.codexReceipt === undefined ? {} : { codexReceipt: delivery.codexReceipt }),
        detail: delivery.detail,
        outcome: delivery.outcome,
        role,
        wake,
      },
    });
    return delivery.outcome === "guarded" || delivery.outcome === "failed"
      ? reportWakeFailures(store, context.layout, role)
      : null;
  });
  if (target.harness === "codex") {
    try {
      removeCompletedCodexReceipt(
        codexReceiptDirectory(context.layout),
        wake,
        store.event(`wake.completed:${wake}`),
      );
    } catch {
      // A receipt left behind is redundant; store prune removes it.
    }
  }
  await wakeCoordinator(context, reported);
  return {
    status: delivery.outcome,
    wake,
    ...(delivery.outcome === "failed" && delivery.detail !== null
      ? { reason: delivery.detail }
      : {}),
  };
}

/**
 * Whether an original stored after the outstanding wake comes from a sender none of the
 * originals that wake covers, by claim or by coalescing, came from. A wake recorded without its
 * originals covers every sender.
 */
function newSender(store: Store, role: string, outstanding: { id: string; seq: number }): boolean {
  const covered = new Set(
    store.index
      .rows("message_wakes")
      .filter(({ wake_id }) => wake_id === outstanding.id)
      .map(({ message_id }) => store.index.get("messages", [message_id as string])?.from_role),
  );
  return (
    covered.size > 0 &&
    coalescedMessages(store, role, outstanding.id, outstanding.seq).some(
      (id) => !covered.has(store.index.get("messages", [id])?.from_role),
    )
  );
}

/** Whether the outstanding wake `id` is a claim whose completion never came. */
function abandonedClaim(store: Store, id: string): boolean {
  const row = store.index.get("wakes", [id]);
  return (
    row !== undefined &&
    row.completed_at == null &&
    Date.parse(store.now()) - Date.parse(String(row.at)) >= ABANDONED_CLAIM_MS
  );
}

/** The stored cause of an adapter error: its refusal code, else its system error code. */
function wakeErrorReason(error: unknown): string {
  if (error instanceof StoreError) {
    return safeWakeReason(error.code, "wake-error");
  }
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return safeWakeReason(
    typeof code === "string" ? `wake-error-${code.toLowerCase()}` : null,
    "wake-error",
  );
}

/** Wake the coordinator after a stored failure report. It never reports its own wakes. */
async function wakeCoordinator(
  context: WakeContext,
  coordinator: string | null | undefined,
): Promise<void> {
  if (coordinator != null) {
    await wakeRecipient(context, coordinator);
  }
}
