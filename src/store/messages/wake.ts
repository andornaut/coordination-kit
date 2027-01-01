// A durable send may wake its recipient role with a fixed notice. The wake goes to the
// session the messages are offered to: the one that has the item of a message while it runs, else the lead
// when it is known to run, else the first session of the role that is, else the lead; a stopped one leaves
// the messages waiting. One adapter per harness delivers it: Codex through the control socket, into the
// running turn or the queue, and the others through the session's wake file, which the wake service announces.
import { randomUUID } from "node:crypto";

import {
  queueEntries,
  type QueueEntry,
  QueueInventoryError,
} from "../../adapters/codex/inventory.ts";
import { recipientInput, sendNotice, startQueue } from "../../adapters/codex/queue.ts";
import { NativeTimeout, type RpcClient, RpcError } from "../../adapters/codex/rpc.ts";
import { connectionLive } from "../../adapters/shared/connection.ts";
import {
  isWakeText,
  WAKE_TEXT_FORMAT,
  wakeText,
  writeWakeFile,
} from "../../adapters/shared/wakeFile.ts";
import { command } from "../../core/cli/command.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import { withWorkspaceWake, workspaceWakePaused } from "../../core/configuration/workspaceWake.ts";
import { JsonFileError } from "../../core/files/durable.ts";
import { isRecord } from "../../core/validate.ts";
import type { Harness, Registry } from "../../registry/schema.ts";
import { leadAt, sessionNamed, sessionsAt } from "../../registry/sessions.ts";
import { readRegistry, RegistryInvalid, RegistryRoleUnconfigured } from "../../registry/store.ts";
import { probeService } from "../../service/probe.ts";
import type { Store } from "../db.ts";
import { questionGuard } from "../decisions/questions.ts";
import type { ProjectionRow } from "../projectionIndex.ts";
import { EXPECTED_GUARDS } from "../projections/messages.ts";
import { blockerPayload, safeWakeBlocker, safeWakeReason } from "../projections/messageWake.ts";
import { MANUAL_LIST_REQUIRED } from "../recorded.ts";
import {
  connectCodex,
  type RunningContext,
  type RunState,
  sessionStates,
} from "../sessions/running.ts";
import {
  type Actor,
  StoreError,
  type WakeBlocker,
  type WakeGuard,
  type WakeOutcome,
} from "../types.ts";
import {
  type Members,
  memberState,
  offeredIds,
  probedAt,
  senderKey,
  sendersOf,
  waitingRows,
} from "./messages.ts";
import { reportWakeFailures } from "./recovery.ts";
import { OPEN_MESSAGE_STATES } from "./states.ts";
import { isCurrentWorkAction } from "./workActions.ts";

export type WakePorts = NonNullable<RunningContext["ports"]>;

interface WakeContext {
  /** The running CLI entry the Codex notice names; absent for in-process callers. */
  readonly entry?: string;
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
  readonly session: string;
  readonly harness: Harness;
  readonly conversation: string;
  /** A Claude or Vibe session without a connection to the wake service: it reads its messages by hand. */
  readonly manual?: true;
  /** The role as the choice probed it. */
  readonly members: Members;
}

type Choice = Target | { readonly reason: string; readonly harness: Harness | null };

interface WakeClaim {
  readonly count: number;
  readonly target: Target;
  /** The notice a Codex wake sends, as the claim records its parts. */
  readonly text?: string;
}

interface Delivery {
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
  address: string,
  target: Target,
  wake: { readonly id: string; readonly count: number; readonly text?: string },
  attempt: { sending: boolean },
) => Promise<Delivery>;

/**
 * How long an outstanding wake holds back the next message. One whose messages are still unread then may
 * have led to a turn that failed, for example on a usage limit. A claim with no completion after this long
 * belongs to a process that stopped between claim and completion: a send gives up within seconds (each
 * Codex connection has a 15-second deadline).
 */
export const WAKE_HOLD_MS = 10 * 60_000;

/** The reason a role's messages wait: no session of it runs. */
export const SESSION_NOT_RUNNING = "session-not-running";

/** A wake to make: to `chosen`, for the messages `messages` lists when the wake is claimed. */
interface Planned {
  readonly chosen: Choice;
  readonly messages: () => string[];
}

/**
 * The wakes for `address`, each to one session for the messages offered to it, with the role probed
 * once: `session` alone, else each session, the lead first. A stopped session's wake is refused,
 * so its messages wait. While the workspace pause holds every wake nothing is probed: each
 * session stands in as running, and the guard refuses it. A registry that cannot be read, or a
 * role without the session, gives one refused wake for the role's untaken messages, less those
 * offered to a one-off session of the role.
 */
async function plannedWakes(
  context: WakeContext,
  address: string,
  session: string | undefined,
): Promise<readonly Planned[]> {
  const { store } = context;
  const untaken = () => untakenIds(store, address, session ?? null);
  let registry;
  try {
    registry = readRegistry(context.layout);
  } catch (error) {
    return [{ chosen: { harness: null, reason: registryWakeReason(error) }, messages: untaken }];
  }
  const members = sessionsAt(registry, address);
  const others = probedAt(registry, address).filter((one) => one.address !== address);
  const names = members.map(({ name }) => name);
  const aimed = members.filter(({ name }) => session === undefined || name === session);
  const running = workspaceWakePaused(context.layout)
    ? new Map<string, RunState>([...aimed, ...others].map(({ name }) => [name, true]))
    : await sessionStates(context, [...aimed, ...others]);
  if (aimed.length === 0) {
    const harness = leadAt(registry, address)?.harness ?? null;
    const messages = () => {
      const elsewhere = new Set(
        others.flatMap((one) =>
          offeredIds(store, one.address, one.name, { running, sessions: () => [one.name] }),
        ),
      );
      return untaken().filter((id) => !elsewhere.has(id));
    };
    return [{ chosen: { harness, reason: SESSION_NOT_RUNNING }, messages }];
  }
  const membersAt: Members = { running, sessions: () => names };
  const state = memberState(membersAt, names);
  return aimed.map((member) => ({
    chosen:
      state(member.name) === false
        ? { harness: member.harness, reason: SESSION_NOT_RUNNING }
        : {
            conversation: member.conversation,
            harness: member.harness,
            ...(state(member.name) === "assumed" ||
            (member.harness === "vibe" && connectionLive(context.layout, member.name) !== true)
              ? { manual: true }
              : {}),
            members: membersAt,
            revision: registry.revision,
            session: member.name,
          },
    // What the session's next read takes, less work notices no longer current.
    messages: () =>
      offeredIds(store, address, member.name, membersAt).filter((id) =>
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
  if (error instanceof RegistryRoleUnconfigured) {
    return "registry-role-unconfigured";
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

/**
 * The local guard of a wake to `target`: the workspace pause, then the session's pending questions;
 * a session that reads its messages by hand is refused.
 */
function checkStoreGuard(context: WakeContext, address: string, target: Target): WakeGuard {
  if (workspaceWakePaused(context.layout)) {
    return { reason: WORKSPACE_WAKE_PAUSED, status: "blocked" };
  }
  context.store.refresh();
  const guard = questionGuard(context.store, address, target.session);
  return guard.status === "clear" && target.manual === true
    ? { reason: MANUAL_LIST_REQUIRED, status: "blocked" }
    : guard;
}

const NOTICE_QUEUED = "native-notice-already-queued";
const QUEUE_NOT_STARTED = "queue-not-started";

/**
 * Why nothing shows the session the messages of the wake RESULT later, or null. A refusal is no failure
 * when something else does: its connection, its start, the end of a pause, an answer, or the notice that
 * is queued already. The wake service announces the wake file once it runs again.
 */
export function missedWake({ reason, status }: WakeResult): string | null {
  const later =
    status !== "failed" &&
    reason !== QUEUE_NOT_STARTED &&
    (status !== "refused" ||
      reason === NOTICE_QUEUED ||
      reason?.startsWith("wake-service-") === true ||
      EXPECTED_GUARDS.has(reason ?? null));
  return later ? null : (reason ?? status);
}

const SYSTEM: Actor = { address: null, conversation: null };

/**
 * Untaken messages, less generated work notices whose work moved on. With `session`, only those
 * that session may take: not sent to another session alone.
 */
function untakenIds(store: Store, address: string, session: string | null): string[] {
  return waitingRows(store, address, ["sent"])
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

/** The wake to the role's `target` session that it has not read since and that stands, or null. */
export function outstandingWake(
  store: Pick<Store, "index">,
  address: string,
  target: { readonly session: string; readonly conversation: string },
): { readonly id: string; readonly seq: number } | null {
  const id = store.index.get("wake_state", [address, target.session])?.outstanding;
  const row = typeof id === "string" ? store.index.get("wakes", [id]) : undefined;
  return row !== undefined && wakeStands(row, () => target.conversation)
    ? { id: id as string, seq: Number(row.seq) }
    : null;
}

/** The delivery a blocking guard refuses. */
function refused(address: string, guard: WakeGuard): Delivery {
  return {
    blocker: safeWakeBlocker(guard.blocker, address),
    detail: safeWakeReason(guard.reason, "store-guard"),
    outcome: "refused",
  };
}

const fileWake: WakeAdapter = async (context, address, target, wake) => {
  const guard = checkStoreGuard(context, address, target);
  if (guard.status !== "clear") {
    return refused(address, guard);
  }
  writeWakeFile(() => new Date(context.store.now()), context.layout, {
    count: wake.count,
    session: target.session,
  });
  // The service announces the file whenever it comes back, so the wake is not lost. It is refused,
  // so that the sender hears of it and the next send tries again.
  const { state } = await probeService(process.env);
  return state === "running"
    ? { blocker: null, detail: null, outcome: "accepted" }
    : { blocker: null, detail: `wake-service-${state}`, outcome: "refused" };
};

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
    return queued ? { reason: NOTICE_QUEUED, status: "blocked" } : { status: "clear" };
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

/**
 * The Codex wake: the local guard, then on the control socket the thread's input state and the
 * notice queue, then the claimed text, sent once. A guard that cannot be read refuses.
 */
const codexWake: WakeAdapter = async (context, address, target, wake, attempt) => {
  const recipient = target.conversation;
  const { text } = wake;
  if (text === undefined) {
    throw new StoreError("wake-claim-unavailable");
  }
  const local = (): WakeGuard =>
    sameTarget(context, target)
      ? checkStoreGuard(context, address, target)
      : {
          blocker: { id: address, kind: "registry", owner: address },
          reason: "recipient-conversation-changed",
          status: "blocked",
        };
  let guard = local();
  if (guard.status !== "clear") {
    return refused(address, guard);
  }
  let client: RpcClient;
  try {
    client = await connectCodex(context, 15_000);
  } catch (error) {
    const detail = error instanceof RpcError ? error.category : "transport-unavailable";
    return { blocker: null, detail, outcome: "failed" };
  }
  let held = false;
  let turn: string | null = null;
  try {
    try {
      const input = await recipientInput(client, recipient);
      if ("refusal" in input) {
        guard = { reason: input.refusal, status: "blocked" };
      } else {
        ({ held, turn } = input);
        guard = await noticeQueueGuard(client, recipient);
        if (held && guard.reason === NOTICE_QUEUED && !(await startQueue(client, recipient))) {
          guard = { reason: QUEUE_NOT_STARTED, status: "blocked" };
        }
      }
    } catch (error) {
      const reason = error instanceof RpcError ? error.category : "unknown";
      guard = { reason, status: "blocked" };
    }
    if (guard.status === "clear") {
      guard = local();
    }
    if (guard.status !== "clear") {
      return refused(address, guard);
    }
    attempt.sending = true;
    const sent = await sendNotice(client, turn, { recipient, requestId: wake.id, text });
    if (held && sent.outcome === "accepted" && !(await startQueue(client, recipient))) {
      return { blocker: null, detail: QUEUE_NOT_STARTED, outcome: "ambiguous" };
    }
    return { blocker: null, detail: sent.detail, outcome: sent.outcome };
  } finally {
    client.close();
  }
};

const ADAPTERS: Readonly<Record<Harness, WakeAdapter>> = {
  claude: fileWake,
  codex: codexWake,
  grok: fileWake,
  pi: fileWake,
  "pi-roam": fileWake,
  vibe: fileWake,
};

/**
 * Whether a repeated send of the stored message `id` should attempt a wake: the message is still
 * unread and no wake of it, outstanding or completed, still stands for its session. A first
 * attempt that failed before recording anything leaves the retry to wake under the same guards as
 * a first send.
 */
export function retryWakeNeeded(context: WakeContext, id: string): boolean {
  const { store } = context;
  const message = store.index.get("messages", [id]);
  if (message?.state !== "sent") {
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
    return wake != null && wakeStands(wake, conversation);
  });
}

/**
 * Wake `address` after a write that may give it messages: `session` alone, else each session of the
 * role that has messages offered to it, once each. A session gets no wake when nothing is offered
 * to it or when an outstanding wake to it covers every sender of the later messages; a guard may
 * refuse it. The result is the first accepted wake, else the last one attempted, else `none`. An
 * error is a `failed` wake: the write the wake follows is committed, and a command that failed here
 * would be run again. With `again`, no outstanding wake holds it back, for a session that started since.
 */
export async function wakeRecipient(
  context: WakeContext,
  address: string,
  session?: string,
  again = false,
): Promise<WakeResult> {
  try {
    return await wakeSessions(context, address, session, again);
  } catch (error) {
    return { reason: wakeErrorReason(error), status: "failed" };
  }
}

async function wakeSessions(
  context: WakeContext,
  address: string,
  session: string | undefined,
  again: boolean,
): Promise<WakeResult> {
  const { store } = context;
  store.refresh();
  // A message taken by a session that stopped is offered again, so open messages call for a probe.
  const open = waitingRows(store, address, OPEN_MESSAGE_STATES).some(
    (row) => session === undefined || row.session == null || row.session === session,
  );
  if (!open) {
    return { status: "none" };
  }
  const results: WakeResult[] = [];
  for (const planned of await plannedWakes(context, address, session)) {
    // eslint-disable-next-line no-await-in-loop
    const result = await wakeOnce(context, address, planned, again);
    results.push(result);
  }
  return firstWake(results);
}

/** The first accepted wake of RESULTS, else the last one attempted, else `none`. */
export function firstWake(results: readonly WakeResult[]): WakeResult {
  const attempted = results.filter(({ status }) => status !== "none");
  return (
    attempted.find(({ status }) => status === "accepted") ?? attempted.at(-1) ?? { status: "none" }
  );
}

/**
 * The wake of `messages` to `target`, already recorded as coalesced or refused, or the claim to
 * deliver.
 */
type Claimed = (WakeResult & { readonly reported?: string | null }) | WakeClaim;

/**
 * The outstanding wake to `target` that `messages` wait behind, or null when a new wake goes out:
 * none stands, its claim was abandoned, which ends it as failed, or it may never have reached the
 * conversation or led to a turn that failed.
 */
function coveringWake(
  context: WakeContext,
  address: string,
  target: Choice,
  messages: readonly string[],
): { readonly id: string; readonly coalesced: string[] } | null {
  const { store } = context;
  const outstanding = "session" in target ? outstandingWake(store, address, target) : null;
  if (outstanding === null) {
    return null;
  }
  if (abandonedClaim(store, outstanding.id)) {
    // The claiming process stopped before completing: end its claim as failed and wake again.
    store.append({
      actor: SYSTEM,
      key: `wake.completed:${outstanding.id}`,
      kind: "wake.completed",
      payload: {
        address,
        blocker: null,
        detail: "wake-claim-abandoned",
        outcome: "failed",
        wake: outstanding.id,
      },
    });
    return null;
  }
  // The messages for this session sent since its outstanding wake and outside it.
  const later = messages.filter(
    (id) =>
      Number(store.index.get("messages", [id])!.sent_seq) > outstanding.seq &&
      store.index.get("message_wakes", [id, outstanding.id]) === undefined,
  );
  // An accepted wake may never have reached the conversation: a sender it does not cover wakes the
  // recipient again rather than waiting behind it. So does any new message once the wake is old.
  const again =
    newSender(store, outstanding, later) ||
    (later.length > 0 && isOld(store, store.index.get("wakes", [outstanding.id])));
  return again ? null : { coalesced: later, id: outstanding.id };
}

/**
 * Record what becomes of the wake `wake` of the planned messages, in one transaction: coalesced
 * behind the outstanding wake, refused by a guard, or claimed for delivery.
 */
function claimWake(
  context: WakeContext,
  address: string,
  { chosen, messages: listed }: Planned,
  wake: string,
  again: boolean,
): Claimed {
  const { store } = context;
  const messages = listed();
  const count = messages.length;
  if (count === 0) {
    return { status: "none" };
  }
  const target = currentTarget(context, chosen);
  const outstanding = again ? null : coveringWake(context, address, target, messages);
  if (outstanding !== null) {
    const last = outstanding.coalesced.at(-1);
    if (last !== undefined) {
      store.append({
        actor: SYSTEM,
        key: `wake.coalesced:${outstanding.id}:${last}`,
        kind: "wake.coalesced",
        payload: { address, messages: outstanding.coalesced, wake: outstanding.id },
      });
    }
    return { status: "coalesced", wake: outstanding.id };
  }
  const guard: WakeGuard =
    "reason" in target
      ? {
          blocker: { id: address, kind: "registry", owner: address },
          reason: target.reason,
          status: "blocked",
        }
      : checkStoreGuard(context, address, target);
  if (guard.status !== "clear" || "reason" in target) {
    const reason = safeWakeReason(guard.reason, "store-guard");
    store.append({
      actor: SYSTEM,
      key: `wake.refused:${wake}`,
      kind: "wake.refused",
      payload: {
        address,
        blocker: blockerPayload(safeWakeBlocker(guard.blocker, address)),
        count,
        harness: target.harness,
        messages,
        reason,
        wake,
      },
    });
    return {
      reason,
      reported: reportWakeFailures(store, context.layout, address),
      status: "refused",
      wake,
    };
  }
  const notice =
    target.harness === "codex"
      ? {
          listCommand: command(context.entry, context.layout.root, "msg list"),
          senders: sendersOf(store, messages),
        }
      : undefined;
  store.append({
    actor: SYSTEM,
    key: `wake.claimed:${wake}`,
    kind: "wake.claimed",
    payload: {
      address,
      conversation: target.conversation,
      count,
      harness: target.harness,
      messages,
      session: target.session,
      ...(notice === undefined ? {} : { ...notice, textFormat: WAKE_TEXT_FORMAT }),
      wake,
    },
  });
  return notice === undefined
    ? { count, target }
    : { count, target, text: wakeText(notice.listCommand, notice.senders) };
}

/** Deliver the claimed wake through its harness adapter; an adapter error is a failed delivery. */
async function deliver(
  context: WakeContext,
  address: string,
  { count, target, text }: WakeClaim,
  wake: string,
): Promise<Delivery> {
  const attempt = { sending: false };
  try {
    const attempted = await withWorkspaceWake(context.layout, () =>
      ADAPTERS[target.harness](
        context,
        address,
        target,
        { count, id: wake, ...(text === undefined ? {} : { text }) },
        attempt,
      ),
    );
    return attempted ?? { blocker: null, detail: WORKSPACE_WAKE_PAUSED, outcome: "refused" };
  } catch (error) {
    return {
      blocker: null,
      detail: wakeErrorReason(error),
      outcome: target.harness === "codex" && attempt.sending ? "ambiguous" : "failed",
    };
  }
}

/** Attempt the `planned` wake for `address`. */
async function wakeOnce(
  context: WakeContext,
  address: string,
  planned: Planned,
  again: boolean,
): Promise<WakeResult> {
  const { store } = context;
  const wake = randomUUID();
  const claim = store.transaction(() => claimWake(context, address, planned, wake, again));
  if ("status" in claim) {
    const { reported, ...result } = claim;
    await wakeCoordinator(context, reported);
    return result;
  }
  const delivery = await deliver(context, address, claim, wake);
  const reported = store.transaction(() => {
    store.append({
      actor: SYSTEM,
      key: `wake.completed:${wake}`,
      kind: "wake.completed",
      payload: {
        address,
        blocker: blockerPayload(safeWakeBlocker(delivery.blocker, address)),
        detail: delivery.detail,
        outcome: delivery.outcome,
        wake,
      },
    });
    return delivery.outcome === "refused" || delivery.outcome === "failed"
      ? reportWakeFailures(store, context.layout, address)
      : null;
  });
  await wakeCoordinator(context, reported);
  return {
    status: delivery.outcome,
    wake,
    ...(delivery.outcome === "accepted" || delivery.detail === null
      ? {}
      : { reason: delivery.detail }),
  };
}

/**
 * Whether one of `later`, the messages stored after the outstanding wake, comes from a sender none
 * of the messages that wake covers, by claim or by coalescing, came from. A wake recorded without
 * its messages covers every sender.
 */
function newSender(
  store: Store,
  outstanding: { readonly id: string },
  later: readonly string[],
): boolean {
  const covered = new Set(
    store.index
      .rows("message_wakes")
      .filter(({ wake_id }) => wake_id === outstanding.id)
      .map(({ message_id }) => senderKey(store.index.get("messages", [message_id as string]))),
  );
  return (
    covered.size > 0 &&
    later.some((id) => !covered.has(senderKey(store.index.get("messages", [id]))))
  );
}

/** Whether the outstanding wake `id` is a claim whose completion never came. */
function abandonedClaim(store: Store, id: string): boolean {
  const row = store.index.get("wakes", [id]);
  return row?.completed_at == null && isOld(store, row);
}

/** Whether the wake ROW was claimed WAKE_HOLD_MS ago or earlier. */
const isOld = (store: Store, row: ProjectionRow | undefined): boolean =>
  row !== undefined && Date.parse(store.now()) - Date.parse(String(row.at)) >= WAKE_HOLD_MS;

/** The cause of a failed wake's error: its refusal code, else its system error code. */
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
