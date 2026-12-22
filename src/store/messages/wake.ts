// A durable send may wake its recipient crew with a fixed inbox notice. The wake goes to one
// session: the lead when it runs, else the longest-joined session that runs; with none running the
// messages wait. One adapter per harness delivers it: Claude through the session's wake file, which
// its wake server announces, and Codex through one control-socket queue add.
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import {
  isWakeText,
  WAKE_TEXT_FORMAT,
  wakeText,
  writeWakeFile,
} from "../../adapters/claude/wakeFile.ts";
import { wakeServerStale } from "../../adapters/claude/wakeServer.ts";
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
  type TransportReceipt,
} from "../../adapters/codex/queue.ts";
import {
  connectControl,
  NativeConnectionError,
  NativeTimeout,
  type RpcClient,
  RpcError,
} from "../../adapters/codex/rpc.ts";
import { standaloneWakeThread, ThreadInventoryError } from "../../adapters/codex/wakeThread.ts";
import {
  ControlSocketPathError,
  resolveCodexControlSocket,
} from "../../adapters/shared/endpoints.ts";
import { command } from "../../core/cli/command.ts";
import { type Layout, projectApp } from "../../core/configuration/layout.ts";
import { withWorkspaceWake, workspaceWakePaused } from "../../core/configuration/workspaceWake.ts";
import { JsonFileError } from "../../core/files/durable.ts";
import { LockBusy } from "../../core/files/lock.ts";
import { isCanonicalUuid, sha256Hex } from "../../core/ids.ts";
import { isRecord } from "../../core/validate.ts";
import { crewWorkingDirectory } from "../../registry/crewDirectory.ts";
import { crewLead, crewSessions, sessionNamed, setLineage } from "../../registry/crews.ts";
import type { Harness } from "../../registry/schema.ts";
import {
  readRegistry,
  RegistryCrewUnconfigured,
  RegistryInvalid,
  RevisionConflict,
  updateRegistry,
} from "../../registry/store.ts";
import type { Store } from "../db.ts";
import { questionHoldGuard } from "../decisions/questions.ts";
import { blockerPayload, safeWakeBlocker, safeWakeReason } from "../projections/messageWake.ts";
import { runningSessions } from "../sessions/running.ts";
import {
  type Actor,
  CREW,
  type StoredEvent,
  StoreError,
  type WakeBlocker,
  type WakeGuard,
  type WakeOutcome,
} from "../types.ts";
import { codexReceiptDirectory, removeCompletedCodexReceipt } from "./codexReceipts.ts";
import { codexWakeProof } from "./codexWakeProof.ts";
import { messageRows, returnSessionMessage } from "./messages.ts";
import { reportWakeFailures } from "./recovery.ts";
import { coalescedMessages } from "./wakeEvidence.ts";
import { isCurrentWorkAction } from "./workActions.ts";

/**
 * The store question and hold check, run after the registry checks. The default,
 * `questionHoldGuard`, blocks pending questions and holds on the recipient crew or its app.
 */
export type StoreWakeGuard = (store: Store, crew: string) => WakeGuard;

/** A guard that passes every recipient, for callers that check questions and holds themselves. */

export interface WakePorts {
  /** The Codex control connection; defaults to the resolved control socket. */
  readonly connect?: () => Promise<RpcClient>;
  /** Defaults to `questionHoldGuard`. */
  readonly storeGuard?: StoreWakeGuard;
}

export interface WakeContext {
  /** The running CLI entry the Codex notice names; absent for in-process callers. */
  readonly entry?: string;
  readonly layout: Layout;
  readonly env: NodeJS.ProcessEnv;
  readonly store: Store;
  readonly ports?: WakePorts;
}

/** The wake context of a store service context and its open store. */
export function wakeContext(context: Omit<WakeContext, "store">, store: Store): WakeContext {
  return {
    ...(context.entry === undefined ? {} : { entry: context.entry }),
    env: context.env,
    layout: context.layout,
    store,
    ...(context.ports === undefined ? {} : { ports: context.ports }),
  };
}

export type WakeStatus = WakeOutcome | "coalesced" | "none";

export interface WakeResult {
  readonly status: WakeStatus;
  readonly wake?: string;
  readonly reason?: string;
}

interface Target {
  readonly revision: number;
  readonly session: string;
  readonly harness: Harness;
  readonly conversation: string;
}

type Choice = Target | { readonly reason: string; readonly harness: Harness | null };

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
 * Delivers one claimed wake to the target session on its harness. An adapter sets
 * `attempt.sending` before anything may reach the harness, so an error raised earlier is a plain
 * failure rather than an unknown outcome.
 */
type WakeAdapter = (
  context: WakeContext,
  crew: string,
  target: Target,
  wake: { readonly id: string; readonly count: number },
  attempt: { sending: boolean },
) => Promise<Delivery>;

/**
 * A claim with no completion after this long belongs to a process that stopped between claim and
 * completion: a send gives up within seconds (each Codex connection has a 15-second deadline).
 */
export const ABANDONED_CLAIM_MS = 10 * 60_000;

/** The reason a crew's messages wait: no session of it runs. */
export const SESSION_NOT_RUNNING = "session-not-running";

/**
 * Which session of the crew a wake is for: `session` alone, else `prefer` (an item's assignee or a
 * question's asker) first, then the crew in joining order.
 */
export interface WakeAim {
  readonly session?: string;
  readonly prefer?: string | null;
}

/**
 * The session a wake for `crew` goes to: the first of the aimed sessions that runs, or may run when
 * the Codex control socket cannot tell. With none, the messages wait. While a local guard holds the
 * crew's wakes, the first stands in unchecked: the guard refuses it.
 */
async function chooseTarget(context: WakeContext, crew: string, aim: WakeAim): Promise<Choice> {
  let registry;
  try {
    registry = readRegistry(context.layout);
  } catch (error) {
    return { harness: null, reason: registryWakeReason(error) };
  }
  const members = crewSessions(registry, crew);
  const first = aim.session ?? aim.prefer;
  const sessions = [
    ...members.filter(({ name }) => name === first),
    ...(aim.session === undefined ? members.filter(({ name }) => name !== first) : []),
  ];
  const running =
    sessions.length > 0 && localGuard(context, crew).status !== "clear"
      ? new Map([[sessions[0]!.name, true]])
      : await runningSessions(context, sessions);
  const session = sessions.find(({ name }) => running.get(name) !== false);
  return session === undefined
    ? { harness: crewLead(registry, crew)?.harness ?? null, reason: SESSION_NOT_RUNNING }
    : {
        conversation: session.conversation,
        harness: session.harness,
        revision: registry.revision,
        session: session.name,
      };
}

/** The chosen target as the registry has it now: the same session with the same conversation. */
function currentTarget(context: WakeContext, chosen: Choice): Choice {
  if (!("session" in chosen)) {
    return chosen;
  }
  try {
    const registry = readRegistry(context.layout);
    const session = sessionNamed(registry, chosen.session);
    return session?.conversation === chosen.conversation && session.harness === chosen.harness
      ? { ...chosen, revision: registry.revision }
      : { harness: chosen.harness, reason: "recipient-conversation-changed" };
  } catch (error) {
    return { harness: null, reason: registryWakeReason(error) };
  }
}

/**
 * The wake reason of a registry that could not be read: the refusal code a command would report.
 * Any other error propagates.
 */
function registryWakeReason(error: unknown): string {
  if (error instanceof RegistryInvalid) {
    return "registry-invalid";
  }
  if (error instanceof RegistryCrewUnconfigured) {
    return "registry-crew-unconfigured";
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
 * deadline, refusal or inventory failure that leaves the thread unverified. Any other error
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

function sameTarget(context: WakeContext, target: Target): boolean {
  return "session" in currentTarget(context, target);
}

const WORKSPACE_WAKE_PAUSED = "workspace-wake-paused";
const MANUAL_INBOX_REQUIRED = "manual-inbox-required";

/** The workspace pause, then the crew's questions and holds. */
function localGuard(context: WakeContext, crew: string): WakeGuard {
  if (workspaceWakePaused(context.layout)) {
    return { reason: WORKSPACE_WAKE_PAUSED, status: "blocked" };
  }
  context.store.refresh();
  return (context.ports?.storeGuard ?? questionHoldGuard)(context.store, crew);
}

function checkStoreGuard(context: WakeContext, crew: string, harness: Harness): WakeGuard {
  const guard = localGuard(context, crew);
  return harness === "mistral" && guard.status === "clear"
    ? { reason: MANUAL_INBOX_REQUIRED, status: "blocked" }
    : guard;
}

const SYSTEM: Actor = { conversation: null, crew: null };

/**
 * Untaken messages, less generated work notices whose work moved on. With `session`, only those
 * that session may take: not sent to another session alone, and broadcasts it has not taken.
 */
function untakenIds(store: Store, crew: string, session: string | null): string[] {
  return messageRows(store, crew, ["sent"])
    .filter(
      (row) =>
        isCurrentWorkAction(store, row) &&
        (session === null ||
          ((row.session == null || row.session === session) &&
            (row.recipients == null ||
              (JSON.parse(row.recipients as string) as string[]).includes(session)))),
    )
    .map(({ id }) => id as string);
}

/** One recipient's wake state: pending since a send, and the outstanding wake if any. */
export function wakeState(
  store: Store,
  crew: string,
): { readonly pending: boolean; readonly outstanding: string | null } {
  const row = store.index.get("wake_state", [crew]);
  return { outstanding: (row?.outstanding as string | null) ?? null, pending: row?.pending === 1 };
}

function outstandingWake(store: Store, crew: string, target: Target | null) {
  const id = wakeState(store, crew).outstanding;
  if (id === null) {
    return null;
  }
  const current = store.index.get("wakes", [id]);
  if (
    current?.crew !== crew ||
    (target !== null &&
      (current.harness !== target.harness || current.conversation !== target.conversation))
  ) {
    return null;
  }
  return { id, seq: Number(current.seq) };
}

/** The guard reason of a Claude wake whose wake server runs code no longer installed. */
export const WAKE_SERVER_STALE = "wake-server-stale";

const claudeWake: WakeAdapter = (context, crew, target, wake) => {
  const guard = checkStoreGuard(context, crew, target.harness);
  if (guard.status !== "clear") {
    return Promise.resolve({
      blocker: safeWakeBlocker(guard.blocker, crew),
      detail: safeWakeReason(guard.reason, "store-guard"),
      outcome: "refused",
    });
  }
  if (wakeServerStale(context.layout, target.session, Date.parse(context.store.now()))) {
    // Its server would run code the installed package no longer has, so the wake waits for a
    // reconnected or restarted session rather than standing as an accepted wake it may drop.
    return Promise.resolve({ blocker: null, detail: WAKE_SERVER_STALE, outcome: "refused" });
  }
  writeWakeFile(context.layout, { count: wake.count, session: target.session });
  return Promise.resolve({ blocker: null, detail: null, outcome: "accepted" });
};

function codexOutcome(receipt: TransportReceipt): WakeOutcome {
  switch (receipt.status) {
    case "accepted":
      return "accepted";
    case "blocked":
      return "refused";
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

/** A claim pins the text used to bind native queue entries and definitive receipts. */
export function claimedCodexWakeText(event: StoredEvent | undefined): string {
  if (
    event?.kind !== "wake.claimed" ||
    event.actor.crew !== null ||
    event.actor.conversation !== null ||
    event.actor.worker !== undefined
  ) {
    throw new StoreError("wake-claim-unavailable");
  }
  const { crew, harness, inbox, textFormat, wake } = event.payload;
  if (
    harness !== "codex" ||
    !isCanonicalUuid(wake) ||
    event.key !== `wake.claimed:${wake}` ||
    typeof crew !== "string" ||
    !CREW.test(crew) ||
    textFormat !== WAKE_TEXT_FORMAT ||
    typeof inbox !== "string"
  ) {
    throw new StoreError("wake-claim-unavailable");
  }
  return wakeText(inbox);
}

function queuedWake(entry: QueueEntry): boolean {
  return entry.input.some(
    (item) => isRecord(item) && item.type === "text" && isWakeText(item.text),
  );
}

/** A matching notice and proof unavailable both withhold a new wake for different reasons. */
async function noticeQueueGuard(client: RpcClient, recipient: string): Promise<WakeGuard> {
  try {
    const entries = await queueEntries(client, recipient, 10);
    const queued = entries.some(queuedWake);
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

const codexWake: WakeAdapter = async (context, crew, target, wake, attempt) => {
  const { layout } = context;
  const recipient = target.conversation;
  let refused: WakeGuard | undefined;
  const locallyClear = (): boolean => {
    if (!sameTarget(context, target)) {
      refused = {
        blocker: { id: crew, kind: "registry", owner: crew },
        reason: "recipient-conversation-changed",
        status: "blocked",
      };
      return false;
    }
    const guard = checkStoreGuard(context, crew, target.harness);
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
        const queue = await noticeQueueGuard(client, recipient);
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
  if (claim?.payload.conversation !== recipient || claim.payload.crew !== crew) {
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
    const binding = { receiptSha256, recipient, textSha256: sha256Hex(text) };
    if (status === "accepted" && queueId !== undefined) {
      codexReceipt = { ...binding, queueId, status };
    } else if (status === "rejected" || status === "unsupported") {
      codexReceipt = { ...binding, status };
    }
  }
  return {
    ...(codexReceipt === undefined ? {} : { codexReceipt }),
    blocker: safeWakeBlocker(refused?.blocker, crew),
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

const ADAPTERS: Readonly<Record<Harness, WakeAdapter>> = {
  claude: claudeWake,
  codex: codexWake,
  mistral: () =>
    Promise.resolve({ blocker: null, detail: MANUAL_INBOX_REQUIRED, outcome: "refused" }),
};

// Native reads run outside both writer locks. Apply their result only to the message
// pending wake under the journal writer, taking the registry lock without waiting.
type ThreadCheck =
  | { reason: string }
  | {
      initial: Target;
      conversation: string;
      pending: string[];
      outstanding: string | null;
    };

async function checkStandaloneThread(
  context: WakeContext,
  crew: string,
  initial: Target,
): Promise<ThreadCheck> {
  const { layout, store } = context;
  store.refresh();
  const { outstanding, pending: needed } = wakeState(store, crew);
  const pending = untakenIds(store, crew, initial.session);
  if (!needed || !pending.length) {
    return { reason: "recipient-wake-changed" };
  }
  const guard = checkStoreGuard(context, crew, "codex");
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
    return { reason: "recipient-conversation-changed" };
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
      cwd = crewWorkingDirectory(root, layout.config, crew);
      if (realpathSync(cwd) !== cwd) {
        return { reason: "codex-project-unverified" };
      }
    } catch (error) {
      if (systemError(error)) {
        return { reason: "codex-project-unverified" };
      }
      throw error;
    }
    const result = await standaloneWakeThread(client, cwd, initial.conversation);
    if ("reason" in result) {
      return { reason: result.reason };
    }
    const { conversation } = result;
    if (conversation !== initial.conversation) {
      if (registry.sessions.some((session) => session.conversation === conversation)) {
        return { reason: "codex-replacement-already-bound" };
      }
      const queue = await noticeQueueGuard(client, conversation);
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

function applyThreadCheck(
  context: WakeContext,
  crew: string,
  current: Choice,
  messages: string[],
  check: ThreadCheck | undefined,
): Choice {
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
    return blocked("recipient-conversation-changed");
  }
  if (conversation === initial.conversation) {
    return current;
  }
  if (
    wakeState(store, crew).outstanding !== outstanding ||
    messages.length !== pending.length ||
    pending.some((id, i) => messages[i] !== id)
  ) {
    return blocked("recipient-wake-changed");
  }
  const guard = checkStoreGuard(context, crew, "codex");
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
          const session = draft.sessions.find(({ name }) => name === initial.session)!;
          session.conversation = conversation;
          setLineage(session, "codexResetFrom", []);
        },
        { timeoutSeconds: 0 },
      ),
    );
    if (!updated) {
      return blocked(WORKSPACE_WAKE_PAUSED);
    }
    returnSessionMessage(store, initial.session, conversation);
    return { ...current, conversation, revision: updated.revision };
  } catch (error) {
    return blocked(
      error instanceof RevisionConflict || error instanceof LockBusy
        ? "codex-replacement-write-conflict"
        : registryWakeReason(error),
    );
  }
}

/**
 * Whether a repeated send of the stored message `id` should attempt a wake: the message is
 * still unread and no wake, outstanding or completed, covers it for a current conversation of the
 * crew. A refused wake records no conversation, so it covers the message whatever the sessions. A
 * first attempt that threw before recording anything leaves the retry to wake under the same
 * guards as a first send.
 */
export function retryWakeNeeded(context: WakeContext, crew: string, id: string): boolean {
  const { store } = context;
  const message = store.index.get("messages", [id]);
  if (message?.state !== "sent" || message.to_crew !== crew) {
    return false;
  }
  let conversations: Set<unknown>;
  try {
    conversations = new Set(
      crewSessions(readRegistry(context.layout), crew).map(({ conversation }) => conversation),
    );
  } catch {
    return true;
  }
  return !store.index.rows("message_wakes").some((link) => {
    if (link.message_id !== id) {
      return false;
    }
    const wake = store.index.get("wakes", [link.wake_id as string]);
    return (
      wake?.crew === crew && (wake.conversation == null || conversations.has(wake.conversation))
    );
  });
}

/**
 * Attempt at most one wake for `crew`, after the caller's send has committed. Nothing is sent
 * when no messages need a wake, when a prior wake for the same session remains outstanding and
 * covers every sender of the later messages, or when a guard refuses the operation.
 */
export async function wakeRecipient(
  context: WakeContext,
  crew: string,
  aim: WakeAim = {},
): Promise<WakeResult> {
  const { store } = context;
  const wake = randomUUID();
  store.refresh();
  if (
    !wakeState(store, crew).pending ||
    untakenIds(store, crew, aim.session ?? null).length === 0
  ) {
    return { status: "none" };
  }
  const chosen = await chooseTarget(context, crew, aim);
  const check =
    projectApp(context.layout) !== null && chosen.harness === "codex" && "session" in chosen
      ? await checkStandaloneThread(context, crew, chosen)
      : undefined;
  const claim = store.transaction<(WakeResult & { reported?: string | null }) | WakeClaim>(() => {
    const state = wakeState(store, crew);
    const messages = untakenIds(
      store,
      crew,
      "session" in chosen ? chosen.session : (aim.session ?? null),
    );
    const count = messages.length;
    if (!state.pending || count === 0) {
      return { status: "none" };
    }
    const current = currentTarget(context, chosen);
    const target = applyThreadCheck(context, crew, current, messages, check);
    let outstanding =
      check && "reason" in target
        ? null
        : outstandingWake(store, crew, "session" in target ? target : null);
    if (outstanding !== null && abandonedClaim(store, outstanding.id)) {
      // The claiming process stopped before completing: end its claim as failed and wake again.
      store.append({
        actor: SYSTEM,
        key: `wake.completed:${outstanding.id}`,
        kind: "wake.completed",
        payload: {
          blocker: null,
          crew,
          detail: "wake-claim-abandoned",
          outcome: "failed",
          wake: outstanding.id,
        },
      });
      outstanding = null;
    }
    if (
      outstanding !== null &&
      (newSender(store, crew, outstanding) ||
        ("session" in target &&
          target.harness === "claude" &&
          wakeServerStale(context.layout, target.session, Date.parse(store.now()))))
    ) {
      // An accepted wake may never have reached the conversation: a sender it does not cover, or
      // a wake server left running older code, wakes the recipient again rather than waiting
      // behind it.
      outstanding = null;
    }
    if (outstanding !== null) {
      const later = coalescedMessages(store, crew, outstanding.id, outstanding.seq);
      const last = later.at(-1);
      if (last !== undefined) {
        store.append({
          actor: SYSTEM,
          key: `wake.coalesced:${outstanding.id}:${last}`,
          kind: "wake.coalesced",
          payload: { crew, messages: later, wake: outstanding.id },
        });
      }
      return { status: "coalesced", wake: outstanding.id };
    }
    const guard: WakeGuard =
      "reason" in target
        ? {
            blocker: { id: crew, kind: "registry", owner: crew },
            reason: target.reason,
            status: "blocked",
          }
        : checkStoreGuard(context, crew, target.harness);
    if (guard.status !== "clear" || "reason" in target) {
      const reason = safeWakeReason(guard.reason, "store-guard");
      store.append({
        actor: SYSTEM,
        key: `wake.refused:${wake}`,
        kind: "wake.refused",
        payload: {
          blocker: blockerPayload(safeWakeBlocker(guard.blocker, crew)),
          count,
          crew,
          harness: target.harness,
          messages,
          reason,
          wake,
        },
      });
      return {
        reason,
        reported: reportWakeFailures(store, context.layout, crew),
        status: "refused",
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
        crew,
        harness: target.harness,
        messages,
        session: target.session,
        ...(target.harness === "codex"
          ? {
              inbox: command(context.entry, context.layout.root, "msg inbox"),
              textFormat: WAKE_TEXT_FORMAT,
            }
          : {}),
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
      ADAPTERS[target.harness](context, crew, target, { count: claim.count, id: wake }, attempt),
    );
    delivery = attempted ?? { blocker: null, detail: WORKSPACE_WAKE_PAUSED, outcome: "refused" };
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
        blocker: blockerPayload(safeWakeBlocker(delivery.blocker, crew)),
        ...(delivery.codexReceipt === undefined ? {} : { codexReceipt: delivery.codexReceipt }),
        crew,
        detail: delivery.detail,
        outcome: delivery.outcome,
        wake,
      },
    });
    return delivery.outcome === "refused" || delivery.outcome === "failed"
      ? reportWakeFailures(store, context.layout, crew)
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
 * Whether a message stored after the outstanding wake comes from a sender none of the
 * messages that wake covers, by claim or by coalescing, came from. A wake recorded without its
 * messages covers every sender.
 */
function newSender(store: Store, crew: string, outstanding: { id: string; seq: number }): boolean {
  const covered = new Set(
    store.index
      .rows("message_wakes")
      .filter(({ wake_id }) => wake_id === outstanding.id)
      .map(({ message_id }) => store.index.get("messages", [message_id as string])?.from_crew),
  );
  return (
    covered.size > 0 &&
    coalescedMessages(store, crew, outstanding.id, outstanding.seq).some(
      (id) => !covered.has(store.index.get("messages", [id])?.from_crew),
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
