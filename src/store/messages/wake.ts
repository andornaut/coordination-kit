// A durable send may wake its recipient crew with a fixed inbox notice. The wake goes to the
// session the messages are offered to: the addressee when it is known to run, else the
// longest-joined session that is, else the addressee; a stopped one leaves the messages waiting.
// One adapter per harness delivers it: Claude, Pi and Pi Roam through the session's wake file, which
// its wake server announces, and Codex through one control-socket queue add.
import { randomUUID } from "node:crypto";
import { join } from "node:path";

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
import { NativeTimeout, type RpcClient, RpcError } from "../../adapters/codex/rpc.ts";
import {
  isWakeText,
  WAKE_TEXT_FORMAT,
  wakeText,
  writeWakeFile,
} from "../../adapters/shared/wakeFile.ts";
import { wakeServerStale } from "../../adapters/shared/wakeServer.ts";
import { command } from "../../core/cli/command.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import { withWorkspaceWake, workspaceWakePaused } from "../../core/configuration/workspaceWake.ts";
import { JsonFileError } from "../../core/files/durable.ts";
import { isCanonicalUuid, sha256Hex } from "../../core/ids.ts";
import { isRecord } from "../../core/validate.ts";
import { crewLead, crewSessions, sessionNamed } from "../../registry/crews.ts";
import type { Harness, Registry } from "../../registry/schema.ts";
import { readRegistry, RegistryCrewUnconfigured, RegistryInvalid } from "../../registry/store.ts";
import type { Store } from "../db.ts";
import { holdGuard, questionHoldGuard } from "../decisions/questions.ts";
import type { ProjectionRow } from "../projectionIndex.ts";
import { blockerPayload, safeWakeBlocker, safeWakeReason } from "../projections/messageWake.ts";
import { connectCodex, type RunState, sessionStates } from "../sessions/running.ts";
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
import { crewRunState, type CrewState, messageRows, offeredIds } from "./messages.ts";
import { reportWakeFailures } from "./recovery.ts";
import { OPEN_MESSAGE_STATES } from "./states.ts";
import { isCurrentWorkAction } from "./workActions.ts";

export interface WakePorts {
  /** The Codex control connection; defaults to the resolved control socket. */
  readonly connect?: () => Promise<RpcClient>;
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
  return { ...context, store };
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
  /** A Claude session without a wake server: it reads its inbox by hand. */
  readonly manual?: true;
  /** The crew as the choice probed it. */
  readonly members: CrewState;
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

/** A wake to make: to `chosen`, for the messages `messages` lists when the wake is claimed. */
interface Planned {
  readonly chosen: Choice;
  readonly messages: () => string[];
}

/**
 * The wakes for `crew`, each to one session for the messages offered to it, with the crew probed
 * once: `session` alone, else each session in joining order. A stopped session's wake is refused,
 * so its messages wait. While the workspace pause or a hold holds the crew's wakes nothing is
 * probed: each session stands in as running, and the guard refuses it. A registry that cannot be
 * read, or a crew without the session, gives one refused wake for the crew's untaken messages.
 */
async function plannedWakes(
  context: WakeContext,
  crew: string,
  session: string | undefined,
): Promise<readonly Planned[]> {
  const { store } = context;
  const untaken = () => untakenIds(store, crew, session ?? null);
  let registry;
  try {
    registry = readRegistry(context.layout);
  } catch (error) {
    return [{ chosen: { harness: null, reason: registryWakeReason(error) }, messages: untaken }];
  }
  const members = crewSessions(registry, crew);
  const names = members.map(({ name }) => name);
  const aimed = members.filter(({ name }) => session === undefined || name === session);
  if (aimed.length === 0) {
    const harness = crewLead(registry, crew)?.harness ?? null;
    return [{ chosen: { harness, reason: SESSION_NOT_RUNNING }, messages: untaken }];
  }
  const running = crewWakesHeld(context, crew)
    ? new Map<string, RunState>(aimed.map(({ name }) => [name, true]))
    : await sessionStates(context, aimed);
  const crewState: CrewState = { running, sessions: () => names };
  const state = crewRunState(crewState, names);
  return aimed.map((member) => ({
    chosen:
      state(member.name) === false
        ? { harness: member.harness, reason: SESSION_NOT_RUNNING }
        : {
            conversation: member.conversation,
            harness: member.harness,
            ...(state(member.name) === "assumed" ? { manual: true } : {}),
            members: crewState,
            revision: registry.revision,
            session: member.name,
          },
    // What the session's next read takes, less work notices no longer current.
    messages: () =>
      offeredIds(store, crew, member.name, crewState).filter((id) =>
        isCurrentWorkAction(store, store.index.get("messages", [id])!),
      ),
  }));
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

function sameTarget(context: WakeContext, target: Target): boolean {
  return "session" in currentTarget(context, target);
}

const WORKSPACE_WAKE_PAUSED = "workspace-wake-paused";
const MANUAL_INBOX_REQUIRED = "manual-inbox-required";

/** Whether the workspace pause or a hold withholds every wake of `crew`. */
function crewWakesHeld(context: WakeContext, crew: string): boolean {
  if (workspaceWakePaused(context.layout)) {
    return true;
  }
  context.store.refresh();
  return holdGuard(context.store, crew).status !== "clear";
}

/**
 * The workspace pause, then the crew's holds and, for a wake to `session`, its pending questions.
 */
function localGuard(context: WakeContext, crew: string, session: string | null): WakeGuard {
  if (workspaceWakePaused(context.layout)) {
    return { reason: WORKSPACE_WAKE_PAUSED, status: "blocked" };
  }
  context.store.refresh();
  return questionHoldGuard(context.store, crew, session);
}

/** The local guard of a wake to `target`; a session that reads its inbox by hand is refused. */
function checkStoreGuard(context: WakeContext, crew: string, target: Target): WakeGuard {
  const guard = localGuard(context, crew, target.session);
  return guard.status === "clear" && (target.harness === "mistral" || target.manual === true)
    ? { reason: MANUAL_INBOX_REQUIRED, status: "blocked" }
    : guard;
}

const SYSTEM: Actor = { conversation: null, crew: null };

/**
 * Untaken messages, less generated work notices whose work moved on. With `session`, only those
 * that session may take: not sent to another session alone.
 */
function untakenIds(store: Store, crew: string, session: string | null): string[] {
  return messageRows(store, crew, ["sent"])
    .filter(
      (row) =>
        isCurrentWorkAction(store, row) &&
        (session === null || row.session == null || row.session === session),
    )
    .map(({ id }) => id as string);
}

/**
 * Whether the wake `row` still stands for its session: one refused before it had a target, or one
 * that went to the conversation the session has now, by `conversation` of a session name. A wake
 * to an earlier conversation, before a Claude `/clear` or a Codex rebind, no longer reaches it.
 */
function wakeStands(row: ProjectionRow, conversation: (session: string) => unknown): boolean {
  return row.session == null || row.conversation === conversation(row.session as string);
}

/** The wake to the crew's `target` session that it has not read since and that stands, or null. */
export function outstandingWake(
  store: Pick<Store, "index">,
  crew: string,
  target: { readonly session: string; readonly conversation: string },
): { readonly id: string; readonly seq: number } | null {
  const id = store.index.get("wake_state", [crew, target.session])?.outstanding;
  const row = typeof id === "string" ? store.index.get("wakes", [id]) : undefined;
  return row !== undefined && wakeStands(row, () => target.conversation)
    ? { id: id as string, seq: Number(row.seq) }
    : null;
}

/** The guard reason of a Claude wake whose wake server runs code no longer installed. */
export const WAKE_SERVER_STALE = "wake-server-stale";

const fileWake: WakeAdapter = (context, crew, target, wake) => {
  const guard = checkStoreGuard(context, crew, target);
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
    const guard = checkStoreGuard(context, crew, target);
    refused = guard.status === "blocked" ? guard : undefined;
    return refused === undefined;
  };
  const transport = codexQueueTransport({
    canConnect: locallyClear,
    connect: () => connectCodex(context, 15_000),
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

/** The wake of each harness but Mistral, whose sessions `checkStoreGuard` refuses. */
const ADAPTERS: Readonly<Record<Exclude<Harness, "mistral">, WakeAdapter>> = {
  claude: fileWake,
  codex: codexWake,
  pi: fileWake,
  "pi-roam": fileWake,
};

/**
 * Whether a repeated send of the stored message `id` should attempt a wake: the message is still
 * unread and no wake of it, outstanding or completed, still stands for its session. A first
 * attempt that threw before recording anything leaves the retry to wake under the same guards as
 * a first send.
 */
export function retryWakeNeeded(context: WakeContext, crew: string, id: string): boolean {
  const { store } = context;
  const message = store.index.get("messages", [id]);
  if (message?.state !== "sent" || message.to_crew !== crew) {
    return false;
  }
  let registry: Registry;
  try {
    registry = readRegistry(context.layout);
  } catch {
    return true;
  }
  const conversation = (name: string) => sessionNamed(registry, name)?.conversation;
  return !store.index.rows("message_wakes").some((link) => {
    const wake = link.message_id === id ? store.index.get("wakes", [link.wake_id as string]) : null;
    return wake?.crew === crew && wakeStands(wake, conversation);
  });
}

/**
 * Wake `crew` after a write that may give it messages: `session` alone, else each session of the
 * crew that has messages offered to it, once each. A session gets no wake when nothing is offered
 * to it or when an outstanding wake to it covers every sender of the later messages; a guard may
 * refuse it. The result is the first accepted wake, else the last one attempted, else `none`.
 */
export async function wakeRecipient(
  context: WakeContext,
  crew: string,
  session?: string,
): Promise<WakeResult> {
  const { store } = context;
  store.refresh();
  // A message taken by a session that stopped is offered again, so open messages call for a probe.
  const open = messageRows(store, crew, OPEN_MESSAGE_STATES).some(
    (row) => session === undefined || row.session == null || row.session === session,
  );
  if (!open) {
    return { status: "none" };
  }
  const results: WakeResult[] = [];
  for (const planned of await plannedWakes(context, crew, session)) {
    // eslint-disable-next-line no-await-in-loop
    const result = await wakeOnce(context, crew, planned);
    if (result.status !== "none") {
      results.push(result);
    }
  }
  return (
    results.find(({ status }) => status === "accepted") ?? results.at(-1) ?? { status: "none" }
  );
}

/** Attempt the `planned` wake for `crew`. */
async function wakeOnce(
  context: WakeContext,
  crew: string,
  { chosen, messages: listed }: Planned,
): Promise<WakeResult> {
  const { store } = context;
  const wake = randomUUID();
  const claim = store.transaction<(WakeResult & { reported?: string | null }) | WakeClaim>(() => {
    const messages = listed();
    const count = messages.length;
    if (count === 0) {
      return { status: "none" };
    }
    const target = currentTarget(context, chosen);
    let outstanding = "session" in target ? outstandingWake(store, crew, target) : null;
    // The messages for this session sent since its outstanding wake and outside it.
    const later = (wake: { readonly id: string; readonly seq: number }) =>
      messages.filter(
        (id) =>
          Number(store.index.get("messages", [id])!.sent_seq) > wake.seq &&
          store.index.get("message_wakes", [id, wake.id]) === undefined,
      );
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
      (newSender(store, outstanding, later(outstanding)) ||
        ("session" in target &&
          target.harness !== "codex" &&
          wakeServerStale(context.layout, target.session, Date.parse(store.now()))))
    ) {
      // An accepted wake may never have reached the conversation: a sender it does not cover, or
      // a wake server left running older code, wakes the recipient again rather than waiting
      // behind it.
      outstanding = null;
    }
    if (outstanding !== null) {
      const coalesced = later(outstanding);
      const last = coalesced.at(-1);
      if (last !== undefined) {
        store.append({
          actor: SYSTEM,
          key: `wake.coalesced:${outstanding.id}:${last}`,
          kind: "wake.coalesced",
          payload: { crew, messages: coalesced, wake: outstanding.id },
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
        : checkStoreGuard(context, crew, target);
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
      ADAPTERS[target.harness as keyof typeof ADAPTERS](
        context,
        crew,
        target,
        { count: claim.count, id: wake },
        attempt,
      ),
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
/** Whether one of `later` comes from a sender none of the outstanding wake's messages has. */
function newSender(
  store: Store,
  outstanding: { readonly id: string },
  later: readonly string[],
): boolean {
  const covered = new Set(
    store.index
      .rows("message_wakes")
      .filter(({ wake_id }) => wake_id === outstanding.id)
      .map(({ message_id }) => store.index.get("messages", [message_id as string])?.from_crew),
  );
  return (
    covered.size > 0 &&
    later.some((id) => !covered.has(store.index.get("messages", [id])?.from_crew))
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
