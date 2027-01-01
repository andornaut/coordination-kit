// Messages over the store: sent to a role, an item, one session or every session of a role, taken
// by the session that reads it with `msg list`, then closed by any session of the role or the
// operator. Every function trusts its `actor`; the CLI resolves it from the calling session, an
// explicit sender, or the operator. Wakes are separate and never change message state.
import { randomUUID } from "node:crypto";

import { ELSEWHERE, roleOf } from "../../core/address.ts";
import { isCanonicalUuid, sha256Hex } from "../../core/ids.ts";
import { MAX_BODY_BYTES } from "../../core/limits.ts";
import type { Registry, SessionRecord } from "../../registry/schema.ts";
import { sessionNamesAt } from "../../registry/store.ts";
import type { Store } from "../db.ts";
import { normalizeLinks } from "../eventCodec.ts";
import type { Cell, ProjectionRow } from "../projectionIndex.ts";
import { secretShape } from "../secrets.ts";
import { isOperator, type SessionActor, systemSender } from "../sessions/identity.ts";
import {
  mayHold,
  offerTarget,
  reachable,
  type RunningContext,
  type RunState,
  sessionStates,
} from "../sessions/running.ts";
import {
  type Actor,
  ADDRESS,
  ensure,
  type Json,
  type JsonObject,
  type MessageLink,
  type MessageState,
  type MessageView,
  ReasonedStoreError,
  type StoredEvent,
} from "../types.ts";
import { OPEN_MESSAGE_STATES } from "./states.ts";

type Row = ProjectionRow;

function parse<T>(value: Cell | undefined): T {
  return JSON.parse((value as string | undefined) ?? "null") as T;
}

/**
 * Whether the session bound to the sender, or Coordination Kit itself, sent the message, and the
 * conversation that sent it: null for a declared sender or Coordination Kit.
 */
function verifiedSender(
  store: Pick<Store, "eventAt">,
  row: Row,
): { readonly verified: boolean; readonly conversation: string | null } {
  const event = store.eventAt(Number(row.sent_seq));
  const sender = row.from_address as string;
  const sent = event?.kind === "msg.sent" && event.actor.address === sender && ADDRESS.test(sender);
  const native =
    sent && isCanonicalUuid(event.actor.conversation) ? event.actor.conversation : null;
  return {
    conversation: native,
    verified: native !== null || (sent && systemSender(event.actor, sender)),
  };
}

type Reader = Pick<Store, "index" | "event" | "eventAt">;

/**
 * The sender as reads show it: a role of this root, or of `fromRoot`, another workspace. A session
 * elsewhere whose role is unknown reads as `ELSEWHERE`, with its root or null.
 */
export function senderOf(row: Row): { readonly from: string; readonly fromRoot: string | null } {
  return {
    from: ((row.from_sender as string | null | undefined) ?? row.from_address) as string,
    fromRoot: (row.from_root as string | null | undefined) ?? null,
  };
}

/** One value per sender, for telling senders apart. */
export function senderKey(row: Row | undefined): string | undefined {
  return row === undefined ? undefined : JSON.stringify(senderOf(row));
}

function rowView(store: Reader, row: Row, includeBody: boolean): MessageView {
  const { conversation, verified } = verifiedSender(store, row);
  const nullable = (key: string) => (row[key] as string | null) ?? null;
  return {
    bodySha256: row.body_sha256 as string,
    closedAt: nullable("closed_at"),
    createdAt: row.created_at as string,
    ...senderOf(row),
    fromConversation: conversation,
    fromSession: nullable("from_session"),
    fyi: row.fyi === 1,
    id: row.id as string,
    item: nullable("item"),
    links: parse<MessageLink[]>(row.links),
    senderVerification: verified ? "verified" : "declared",
    session: nullable("session"),
    state: row.state as MessageState,
    takenAt: nullable("taken_at"),
    takenBy: nullable("taken_by"),
    to: row.to_address as string,
    ...(includeBody ? { body: row.body as string } : {}),
  };
}

export function messageRow(store: Pick<Store, "index">, id: string): Row | undefined {
  return store.index.get("messages", [id]);
}

/**
 * The session that has the item of the message `row`, or null: one of the role, or the one-off session of
 * the item, which has an address of its own.
 */
function itemHolder(
  { index }: Pick<Store, "index">,
  row: Row,
): { readonly address: string; readonly name: string } | null {
  if (row.item == null || row.session != null) {
    return null;
  }
  const item = row.item as string;
  const at = item.indexOf(":");
  const work = index.get("work", [item.slice(0, at), item.slice(at + 1)]);
  if (work?.assignee == null || work.finished_at != null) {
    return null;
  }
  const name = work.assignee as string;
  const role = row.to_address as string;
  const address = (index.get("sessions", [name])?.address as string | undefined) ?? role;
  return roleOf(address) === role ? { address, name } : null;
}

/** The addresses whose sessions can be offered the message `row`: the role, and first that of its item's holder. */
export const readersOf = (store: Pick<Store, "index">, row: Row): string[] => [
  ...new Set([itemHolder(store, row)?.address, row.to_address as string].filter((a) => a != null)),
];

/** Message rows in send order, optionally narrowed to those that `address` can be offered and to states. */
export function messageRows(
  store: Pick<Store, "index">,
  address: string | null,
  states?: readonly MessageState[],
): Row[] {
  return store.index
    .rows("messages")
    .filter(
      (row) =>
        (address === null || readersOf(store, row).includes(address)) &&
        (states === undefined || states.includes(row.state as MessageState)),
    )
    .sort((a, b) => Number(a.sent_seq) - Number(b.sent_seq));
}

/** The role's message rows that wait for a read: all but those for information only. */
export function waitingRows(
  store: Pick<Store, "index">,
  address: string | null,
  states: readonly MessageState[],
): Row[] {
  return messageRows(store, address, states).filter((row) => row.fyi !== 1);
}

interface SendInput {
  readonly id: string;
  /** The role's address. */
  readonly to: string;
  readonly body: string;
  readonly links?: readonly MessageLink[];
  /** The one session of the role it is for. */
  readonly session?: string;
  /** The `PROJECT:WORK_ID` item of the role it is for. */
  readonly item?: string;
  /** For information only. */
  readonly fyi?: boolean;
  /** The sending session's role and root in another workspace; the actor is then `ELSEWHERE`. */
  readonly origin?: Origin;
}

/** A session of another workspace: its role, its name and the absolute path of its root. */
export interface Origin {
  /** The session's role, null when it could not be identified. */
  readonly address: string | null;
  /** The absolute path of its root, null without one. */
  readonly root: string | null;
  /** The session's name, null with its role. */
  readonly session: string | null;
}

interface SendResult {
  readonly message: MessageView;
  /** The sender already stored this ID for the same recipient; nothing was written. */
  readonly duplicate: boolean;
}

/** The session that records an event, by its name; none for the operator or a declared sender. */
function bySession(actor: Actor): { readonly bySession?: string } {
  return "session" in actor ? { bySession: (actor as SessionActor).session } : {};
}

/** Refuse a body that is empty, too large or has the shape of a secret. */
export function checkBody(body: string): void {
  ensure(typeof body === "string" && body !== "", "empty-body");
  ensure(Buffer.byteLength(body, "utf8") <= MAX_BODY_BYTES, "body-too-large");
  ensure(secretShape(body) === null, "body-secret");
}

/**
 * Commit the message from `actor.role`. The same ID again from the same sender to the same role,
 * session and item returns the stored message, whatever the new body, links and `fyi` (the first
 * write wins); any other reuse is `id-conflict`. Bodies matching a secret shape are refused with
 * `body-secret`.
 */
export function sendMessage(store: Store, actor: Actor, input: SendInput): SendResult {
  ensure(actor.address !== null && ADDRESS.test(actor.address), "actor-invalid");
  ensure(isCanonicalUuid(input.id), "id-invalid");
  ensure(ADDRESS.test(input.to), "address-invalid");
  const { origin } = input;
  ensure(
    (origin === undefined) === (actor.address !== ELSEWHERE) &&
      (origin === undefined ||
        ((origin.address === null || ADDRESS.test(origin.address)) &&
          (origin.root === null || origin.root.startsWith("/")))),
    "actor-invalid",
  );
  return store.transaction(() => {
    const existing = messageRow(store, input.id);
    if (existing !== undefined) {
      const same =
        existing.from_address === actor.address &&
        (existing.from_root ?? null) === (origin?.root ?? null) &&
        (existing.from_sender ?? null) === (origin?.address ?? null) &&
        existing.to_address === input.to &&
        (existing.session ?? null) === (input.session ?? null) &&
        (existing.item ?? null) === (input.item ?? null);
      if (!same) {
        throw new ReasonedStoreError(
          "id-conflict",
          "you used this --key for another recipient; use one key per recipient",
        );
      }
      return { duplicate: true, message: rowView(store, existing, false) };
    }
    checkBody(input.body);
    const links = normalizeLinks(input.links ?? []);
    const at = store.now();
    store.append({
      actor,
      at,
      key: `msg.sent:${input.id}`,
      kind: "msg.sent",
      payload: {
        body: input.body,
        bodySha256: sha256Hex(input.body),
        createdAt: at,
        from: actor.address,
        // Flat fields: a rename here maps `from`, `to`, `address` and `bySession`, never the role
        // or the session of another root.
        ...bySession(actor),
        ...(origin?.address == null ? {} : { fromAddress: origin.address }),
        ...(origin?.root == null ? {} : { fromRoot: origin.root }),
        ...(origin?.session == null ? {} : { fromSession: origin.session }),
        id: input.id,
        links: links as unknown as Json,
        to: input.to,
        ...(input.session === undefined ? {} : { session: input.session }),
        ...(input.item === undefined ? {} : { item: input.item }),
        ...(input.fyi === true ? { fyi: true } : {}),
      },
    });
    return { duplicate: false, message: rowView(store, messageRow(store, input.id)!, false) };
  });
}

/**
 * The role's sessions, the lead first, read when called, and the state of each as read before, with that of
 * the one-off sessions of the role.
 * A session that left is stopped; one the states lack joined since, and its state is unknown.
 */
export interface Members {
  readonly sessions: () => readonly string[];
  readonly running: ReadonlyMap<string, RunState>;
}

/**
 * The state of `name` among the role's `sessions`: stopped for one not in the role, which left,
 * else as probed, else unknown for one the probe lacks, which joined since.
 */
export function memberState(
  members: Members,
  sessions: readonly string[],
): (name: string) => RunState {
  return (name) =>
    !sessions.includes(name)
      ? false
      : members.running.has(name)
        ? members.running.get(name)!
        : null;
}

/** The sessions whose state tells who is offered the messages of `address`: its own and its one-off ones. */
export const probedAt = (registry: Registry, address: string): SessionRecord[] =>
  registry.sessions.filter((session) =>
    [session.address, roleOf(session.address)].includes(address),
  );

/**
 * The state of `address` for its session `self`, which runs this command: the others are probed.
 */
export async function membersAt(
  context: RunningContext,
  registry: Registry,
  address: string,
  self: string,
): Promise<Members> {
  const others = probedAt(registry, address).filter(({ name }) => name !== self);
  const running = await sessionStates(context, others);
  running.set(self, true);
  return { running, sessions: () => sessionNamesAt(context.layout, address) };
}

/**
 * Whether the open message is offered to the session `caller` at `address`. A message to one session is
 * offered to that session, and one to an item to the session that has it while that runs, whoever took it
 * before. Any other message is for the role: it stays with the session that took it while that session
 * may hold it, and else goes to the `offerTarget` of the lead.
 */
function offered(
  store: Reader,
  row: Row,
  { address, name: caller }: { readonly address: string; readonly name: string },
  members: Members,
  sessions: readonly string[],
): boolean {
  if (row.session != null) {
    return row.session === caller;
  }
  const state = memberState(members, sessions);
  const taker = (row.taken_by as string | null) ?? null;
  const holder = itemHolder(store, row)?.name;
  if (holder !== undefined) {
    const running = sessions.includes(holder)
      ? state(holder)
      : (members.running.get(holder) ?? false);
    if (reachable(running) || (taker === holder && mayHold(running))) {
      return holder === caller;
    }
  }
  if (row.to_address !== address) {
    return false;
  }
  if (taker !== null && mayHold(state(taker))) {
    return taker === caller;
  }
  const [lead] = sessions;
  return lead !== undefined && offerTarget(sessions, state, lead) === caller;
}

/**
 * The waiting messages of `address` offered to `session` that it has not taken: its next read takes
 * them.
 */
export function offeredIds(
  store: Reader,
  address: string,
  session: string,
  members: Members,
): string[] {
  const sessions = members.sessions();
  const caller = { address, name: session };
  return waitingRows(store, address, OPEN_MESSAGE_STATES)
    .filter((row) => row.taken_by !== session && offered(store, row, caller, members, sessions))
    .map(({ id }) => id as string);
}

/**
 * The sender of each message of `ids` as a wake notice names it, a role elsewhere by its own name.
 */
export function sendersOf(store: Pick<Store, "index">, ids: readonly string[]): string[] {
  return ids.map((id) => {
    const { from } = senderOf(messageRow(store, id)!);
    return from === ELSEWHERE ? "a session without a known role" : from;
  });
}

interface MessageList {
  readonly address: string;
  readonly session: string;
  /** The messages the caller has, with their bodies. */
  readonly messages: readonly MessageView[];
  /** The role's other open messages, without their bodies. */
  readonly others: readonly MessageView[];
}

/**
 * Take the messages offered to the calling session in one event, which also clears a wake that
 * went to it, close those for information only, and list them all with their bodies beside the
 * role's other open messages. With `peek` nothing is recorded.
 */
export function takeMessages(
  store: Store,
  actor: SessionActor,
  members: Members,
  peek = false,
): MessageList {
  const { address, session } = actor;
  return store.transaction(() => {
    const sessions = members.sessions();
    const caller = { address, name: session };
    const open = messageRows(store, address, OPEN_MESSAGE_STATES);
    const mine = open.filter((row) => offered(store, row, caller, members, sessions));
    const taking = mine.filter((row) => row.taken_by !== session).map((row) => row.id as string);
    // A read with nothing new still records itself when it settles a wake to the session.
    const woken = store.index.get("wake_state", [address, session]) !== undefined;
    if (!peek && (taking.length > 0 || woken)) {
      // The key holds no sequence number: `store prune` renumbers them and keeps the keys.
      store.record({
        actor,
        key: `msg.taken:${session}:${randomUUID()}`,
        kind: "msg.taken",
        payload: { address, messages: taking, session },
      });
    }
    for (const row of peek ? [] : mine.filter(({ fyi }) => fyi === 1)) {
      appendClose(store, actor, row);
    }
    const ids = new Set(mine.map((row) => row.id));
    const current = (row: Row) => (peek ? row : messageRow(store, row.id as string)!);
    return {
      address,
      messages: mine.map((row) => rowView(store, current(row), true)),
      others: open.filter((row) => !ids.has(row.id)).map((row) => rowView(store, row, false)),
      session,
    };
  });
}

/** The stored message `id`; an unknown one is `message-unknown`. */
function storedRow(store: Pick<Store, "index">, id: string): Row {
  const row = messageRow(store, id);
  if (row === undefined) {
    throw new ReasonedStoreError("message-unknown", id);
  }
  return row;
}

/**
 * A message to the caller's role, to the item that the caller has, or that the caller took last; the
 * operator may act on any role's message.
 */
function recipientRow(store: Store, actor: Actor, id: string): Row {
  const row = storedRow(store, id);
  ensure(
    isOperator(actor) ||
      readersOf(store, row).includes(actor.address!) ||
      row.taken_by === (actor as SessionActor).session,
    "recipient-mismatch",
  );
  return row;
}

/**
 * Close the open message `row`. A key already used leaves the message open:
 * `message-close-conflict`, not success.
 */
function appendClose(store: Store, actor: Actor, row: Row): WriteResult {
  const id = row.id as string;
  store.append({
    actor,
    key: `msg.closed:${id}`,
    kind: "msg.closed",
    payload: { id, ...bySession(actor) },
  });
  const closed = messageRow(store, id)!;
  ensure(closed.state === "closed", "message-close-conflict");
  return { duplicate: false, message: rowView(store, closed, false) };
}

/**
 * Close the open messages that `session start --work` sent for the item `work`, which alone name both a
 * session and an item. Whatever takes the item from its session calls this in the same transaction.
 */
export function closeWorkStarts(store: Store, actor: Actor, work: string): void {
  messageRows(store, null, OPEN_MESSAGE_STATES)
    .filter((row) => row.session != null && row.item === work)
    .forEach((row) => appendClose(store, actor, row));
}

export interface WriteResult {
  readonly message: MessageView;
  readonly duplicate: boolean;
}

/** Close a message, taken or not. Closing a closed message is a no-op. */
export function closeMessage(store: Store, actor: Actor, id: string): WriteResult {
  return store.transaction(() => {
    const row = recipientRow(store, actor, id);
    return row.state === "closed"
      ? { duplicate: true, message: rowView(store, row, false) }
      : appendClose(store, actor, row);
  });
}

/** One message's metadata, without its body. */
export function messageStatus(store: Reader, id: string): MessageView {
  return rowView(store, storedRow(store, id), false);
}

/** Read one exact message with its body, for any caller, without recording delivery. */
export function messageWithBody(store: Reader, id: string): MessageView {
  return rowView(store, storedRow(store, id), true);
}

const MESSAGE_KINDS = ["msg.sent", "msg.taken", "msg.closed"];

export interface HistoryEntry {
  readonly seq: number;
  readonly kind: string;
  readonly at: string;
  readonly actor: { readonly address: string | null };
  readonly detail: JsonObject;
}

/** History is metadata only; `msg show ID` reads a body. */
function historyDetail(event: Pick<StoredEvent, "kind" | "payload">): JsonObject {
  const { payload } = event;
  if (event.kind === "msg.sent") {
    const rest: Record<string, Json> = { ...payload };
    delete rest.body;
    return rest;
  }
  return payload;
}

/** How many events a history has without a limit. */
export const HISTORY_LIMIT = 50;

/** The newest message events a history selects, and how many older ones the limit left out. */
export interface History {
  readonly events: HistoryEntry[];
  /** The selected events older than `events` that `limit` left out. */
  readonly omitted: number;
}

/**
 * Message events in seq order, optionally touching one of `roles` (as sender, recipient, reader
 * or actor) and at or after `since`: the newest `limit` of them.
 */
export function messageHistory(
  store: Store,
  options: {
    readonly roles?: readonly string[];
    readonly since?: string;
    readonly limit?: number;
  } = {},
): History {
  const roles = options.roles === undefined ? null : new Set<unknown>(options.roles);
  const since = options.since ?? null;
  const selected = store.events({ kinds: MESSAGE_KINDS }).filter((event) => {
    if (since !== null && event.at < since) {
      return false;
    }
    if (roles === null || roles.has(event.actor.address) || roles.has(event.payload.address)) {
      return true;
    }
    const row =
      typeof event.payload.id === "string" ? messageRow(store, event.payload.id) : undefined;
    return roles.has(row?.from_address) || roles.has(row?.to_address);
  });
  const omitted = Math.max(0, selected.length - (options.limit ?? HISTORY_LIMIT));
  return {
    events: selected.slice(omitted).map((event) => ({
      actor: { address: event.actor.address },
      at: event.at,
      detail: historyDetail(event),
      kind: event.kind,
      seq: event.seq,
    })),
    omitted,
  };
}
