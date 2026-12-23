// Messages over the store: sent to a crew, an item, one session or every session of a crew, taken
// by the session that reads it with `msg inbox`, then closed by any session of the crew or the
// operator. Every function trusts its `actor`; the CLI resolves it from the calling session, an
// explicit sender, or the operator. Wakes are separate and never change message state.
import { randomUUID } from "node:crypto";

import { ELSEWHERE } from "../../core/address.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { crewSessions } from "../../registry/crews.ts";
import type { Registry } from "../../registry/schema.ts";
import { crewNames } from "../../registry/store.ts";
import type { Store } from "../db.ts";
import { requireMessageAnswer } from "../decisions/questions.ts";
import { canonicalJson, normalizeLinks, sha256 } from "../eventCodec.ts";
import type { Cell, ProjectionRow } from "../projectionIndex.ts";
import { secretShape } from "../secrets.ts";
import { isOperator, type SessionActor, systemSender } from "../sessions/identity.ts";
import {
  mayHold,
  offerTarget,
  type RunningContext,
  type RunState,
  sessionStates,
} from "../sessions/running.ts";
import {
  type Actor,
  CREW,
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

const MAX_BODY_BYTES = 1024 * 1024;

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
  const sender = row.from_crew as string;
  const sent = event?.kind === "msg.sent" && event.actor.crew === sender && CREW.test(sender);
  const native =
    sent && isCanonicalUuid(event.actor.conversation) ? event.actor.conversation : null;
  return {
    conversation: native,
    verified: native !== null || (sent && systemSender(event.actor, sender)),
  };
}

type Reader = Pick<Store, "index" | "event" | "eventAt">;

/**
 * The sender as reads show it: a crew of this root, or of `fromRoot`, another workspace. A session
 * elsewhere whose crew is unknown reads as `ELSEWHERE`, with its root or null.
 */
export function senderOf(row: Row): { readonly from: string; readonly fromRoot: string | null } {
  return {
    from: ((row.from_sender as string | null | undefined) ?? row.from_crew) as string,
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
    evidence: parse<string[]>(row.evidence ?? "[]"),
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
    supersededBy: nullable("superseded_by"),
    takenAt: nullable("taken_at"),
    takenBy: nullable("taken_by"),
    to: row.to_crew as string,
    work: nullable("work"),
    ...(includeBody ? { body: row.body as string } : {}),
  };
}

export function messageRow(store: Pick<Store, "index">, id: string): Row | undefined {
  return store.index.get("messages", [id]);
}

/** Message rows in send order, optionally narrowed to a recipient and states. */
export function messageRows(
  store: Pick<Store, "index">,
  crew: string | null,
  states?: readonly MessageState[],
): Row[] {
  return store.index
    .rows("messages")
    .filter(
      (row) =>
        (crew === null || row.to_crew === crew) &&
        (states === undefined || states.includes(row.state as MessageState)),
    )
    .sort((a, b) => Number(a.sent_seq) - Number(b.sent_seq));
}

/** The crew's message rows that wait for a read: all but those for information only. */
export function waitingRows(
  store: Pick<Store, "index">,
  crew: string | null,
  states: readonly MessageState[],
): Row[] {
  return messageRows(store, crew, states).filter((row) => row.fyi !== 1);
}

interface SendInput {
  readonly id: string;
  /** The crew's address. */
  readonly to: string;
  readonly body: string;
  readonly links?: readonly MessageLink[];
  /** The one session of the crew it is for. */
  readonly session?: string;
  /** The `APP:WORK_ID` item of the crew it is for. */
  readonly item?: string;
  /** For information only. */
  readonly fyi?: boolean;
  /** The sending session's crew and root in another workspace; the actor is then `ELSEWHERE`. */
  readonly origin?: Origin;
}

/** A session of another workspace: its crew, its name and the absolute path of its root. */
export interface Origin {
  /** The session's crew, null when it could not be identified. */
  readonly crew: string | null;
  /** The absolute path of its root, null without one. */
  readonly root: string | null;
  /** The session's name, null with its crew. */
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

/**
 * Commit the message from `actor.crew`. The same ID again from the same sender to the same crew,
 * session and item returns the stored message, whatever the new body, links and `fyi` (the first
 * write wins); any other reuse is `id-conflict`. Bodies matching a secret shape are refused with
 * `body-secret`.
 */
export function sendMessage(store: Store, actor: Actor, input: SendInput): SendResult {
  ensure(actor.crew !== null && CREW.test(actor.crew), "actor-invalid");
  ensure(isCanonicalUuid(input.id), "id-invalid");
  ensure(CREW.test(input.to), "crew-invalid");
  const { origin } = input;
  ensure(
    (origin === undefined) === (actor.crew !== ELSEWHERE) &&
      (origin === undefined ||
        ((origin.crew === null || CREW.test(origin.crew)) &&
          (origin.root === null || origin.root.startsWith("/")))),
    "actor-invalid",
  );
  return store.transaction(() => {
    const existing = messageRow(store, input.id);
    if (existing !== undefined) {
      const same =
        existing.from_crew === actor.crew &&
        (existing.from_root ?? null) === (origin?.root ?? null) &&
        (existing.from_sender ?? null) === (origin?.crew ?? null) &&
        existing.to_crew === input.to &&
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
    ensure(typeof input.body === "string" && input.body !== "", "empty-body");
    ensure(Buffer.byteLength(input.body, "utf8") <= MAX_BODY_BYTES, "body-too-large");
    ensure(secretShape(input.body) === null, "body-secret");
    const links = normalizeLinks(input.links ?? []);
    const at = store.now();
    store.append({
      actor,
      at,
      key: `msg.sent:${input.id}`,
      kind: "msg.sent",
      payload: {
        body: input.body,
        bodySha256: sha256(input.body),
        createdAt: at,
        from: actor.crew,
        // Flat fields: a rename here maps `from`, `to`, `crew` and `bySession`, never the crew or
        // the session of another root.
        ...bySession(actor),
        ...(origin?.crew == null ? {} : { fromCrew: origin.crew }),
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
 * The crew's sessions in joining order, read when called, and the state of each as read before.
 * A session that left is stopped; one the states lack joined since, and its state is unknown.
 */
export interface CrewState {
  readonly sessions: () => readonly string[];
  readonly running: ReadonlyMap<string, RunState>;
}

/**
 * The state of `name` among the crew's `sessions`: stopped for one not in the crew, which left,
 * else as probed, else unknown for one the probe lacks, which joined since.
 */
export function crewRunState(
  members: CrewState,
  sessions: readonly string[],
): (name: string) => RunState {
  return (name) =>
    !sessions.includes(name)
      ? false
      : members.running.has(name)
        ? members.running.get(name)!
        : null;
}

/** The state of `crew` for its session `self`, which runs this command: the others are probed. */
export async function crewState(
  context: RunningContext,
  registry: Registry,
  crew: string,
  self: string,
): Promise<CrewState> {
  const others = crewSessions(registry, crew).filter(({ name }) => name !== self);
  const running = await sessionStates(context, others);
  running.set(self, true);
  return { running, sessions: () => crewNames(context.layout, crew) };
}

/**
 * Whether the open message is offered to `caller`. A message to one session is offered to that
 * session. Any other message stays with the session that took it while that session may hold it.
 * Else it goes to the `offerTarget` of its addressee, the item's assignee or else the lead.
 */
function offered(
  store: Reader,
  row: Row,
  caller: string,
  sessions: readonly string[],
  state: (name: string) => RunState,
): boolean {
  if (row.session != null) {
    return row.session === caller;
  }
  const holder = (row.taken_by as string | null) ?? null;
  if (holder !== null && mayHold(state(holder))) {
    return holder === caller;
  }
  const addressee =
    (row.item == null ? null : itemAssignee(store, row.item as string)) ?? sessions[0];
  return addressee !== undefined && offerTarget(sessions, state, addressee) === caller;
}

/** The waiting messages of `crew` offered to `session` that it has not taken: its next read takes them. */
export function offeredIds(
  store: Reader,
  crew: string,
  session: string,
  members: CrewState,
): string[] {
  const sessions = members.sessions();
  const state = crewRunState(members, sessions);
  return waitingRows(store, crew, OPEN_MESSAGE_STATES)
    .filter((row) => row.taken_by !== session && offered(store, row, session, sessions, state))
    .map(({ id }) => id as string);
}

/** The sender of each message of `ids` as a wake notice names it, a crew elsewhere by its own name. */
export function sendersOf(store: Pick<Store, "index">, ids: readonly string[]): string[] {
  return ids.map((id) => {
    const { from } = senderOf(messageRow(store, id)!);
    return from === ELSEWHERE ? "an unknown session" : from;
  });
}

/** The session an `APP:WORK_ID` item is assigned to, or null. */
function itemAssignee(store: Pick<Store, "index">, item: string): string | null {
  const at = item.indexOf(":");
  const row = store.index.get("work", [item.slice(0, at), item.slice(at + 1)]);
  return (row?.assignee as string | null | undefined) ?? null;
}

interface InboxResult {
  readonly crew: string;
  readonly session: string;
  /** The messages the caller has, with their bodies. */
  readonly messages: readonly MessageView[];
  /** The crew's other open messages, without their bodies. */
  readonly others: readonly MessageView[];
}

/**
 * Take the messages offered to the calling session in one event, which also clears a wake that
 * went to it, close those for information only, and list them all with their bodies beside the
 * crew's other open messages. With `peek` nothing is recorded.
 */
export function takeInbox(
  store: Store,
  actor: SessionActor,
  members: CrewState,
  peek = false,
): InboxResult {
  const { crew, session } = actor;
  return store.transaction(() => {
    const sessions = members.sessions();
    const state = crewRunState(members, sessions);
    const open = messageRows(store, crew, OPEN_MESSAGE_STATES);
    const mine = open.filter((row) => offered(store, row, session, sessions, state));
    const taking = mine.filter((row) => row.taken_by !== session).map((row) => row.id as string);
    // A read with nothing new still records itself when it settles a wake to the session.
    const woken = store.index.get("wake_state", [crew, session]) !== undefined;
    if (!peek && (taking.length > 0 || woken)) {
      // The key holds no sequence number: `store prune` renumbers them and keeps the keys.
      store.record({
        actor,
        key: `msg.taken:${session}:${randomUUID()}`,
        kind: "msg.taken",
        payload: { crew, messages: taking, session },
      });
    }
    for (const row of peek ? [] : mine.filter(({ fyi }) => fyi === 1)) {
      const id = row.id as string;
      appendClose(store, actor, row, { evidence: [], id, supersededBy: null, work: null });
    }
    const ids = new Set(mine.map((row) => row.id));
    const current = (row: Row) => (peek ? row : messageRow(store, row.id as string)!);
    return {
      crew,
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

/** A message to the caller's crew; the operator may act on any crew's message. */
function recipientRow(store: Store, actor: Actor, id: string): Row {
  const row = storedRow(store, id);
  ensure(isOperator(actor) || row.to_crew === actor.crew, "recipient-mismatch");
  return row;
}

/**
 * Close the open message `row`. A key already used leaves the message open:
 * `message-close-conflict`, not success.
 */
function appendClose(store: Store, actor: Actor, row: Row, payload: JsonObject): WriteResult {
  const id = row.id as string;
  store.append({
    actor,
    key: `msg.closed:${id}`,
    kind: "msg.closed",
    payload: { ...payload, ...bySession(actor) },
  });
  const closed = messageRow(store, id)!;
  ensure(closed.state === "closed", "message-close-conflict");
  return { duplicate: false, message: rowView(store, closed, false) };
}

export interface CloseInput {
  readonly question?: string;
  readonly work?: string;
  readonly supersededBy?: string;
  readonly evidence?: readonly string[];
}

export interface WriteResult {
  readonly message: MessageView;
  readonly duplicate: boolean;
}

/**
 * Close a message, taken or not. Repeating the same close is a no-op; any other change to a closed
 * message is `message-closed`.
 */
export function closeMessage(
  store: Store,
  actor: Actor,
  id: string,
  input: CloseInput = {},
): WriteResult {
  const evidence = [
    ...new Set([
      ...(input.evidence ?? []),
      ...(input.question === undefined ? [] : [`question:${input.question}`]),
    ]),
  ].sort();
  return store.transaction(() => {
    const row = recipientRow(store, actor, id);
    if (input.question !== undefined) {
      requireMessageAnswer(store, row.to_crew as string, input.question, {
        bodySha256: row.body_sha256 as string,
        id,
      });
    }
    const payload: JsonObject = {
      evidence,
      id,
      supersededBy: input.supersededBy ?? null,
      work: input.work ?? null,
    };
    if (row.state === "closed") {
      ensure(
        ((row.work as string | null) ?? null) === payload.work &&
          ((row.superseded_by as string | null) ?? null) === payload.supersededBy &&
          canonicalJson(parse(row.evidence ?? "[]")) === canonicalJson(evidence),
        "message-closed",
      );
      return { duplicate: true, message: rowView(store, row, false) };
    }
    if (input.supersededBy !== undefined) {
      ensure(
        input.supersededBy !== id && messageRow(store, input.supersededBy) !== undefined,
        "superseded-by-invalid",
      );
    }
    return appendClose(store, actor, row, payload);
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
  readonly actor: { readonly crew: string | null; readonly worker: string | null };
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

/** The newest message events a history selects, and how many older ones the limit left out. */
export interface History {
  readonly events: HistoryEntry[];
  /** The selected events older than `events` that `limit` left out. */
  readonly omitted: number;
}

/**
 * Message events in seq order, optionally touching one of `crews` (as sender, recipient, reader
 * or actor) and at or after `since`: the newest `limit` of them, 1000 by default.
 */
export function messageHistory(
  store: Store,
  options: {
    readonly crews?: readonly string[];
    readonly since?: string;
    readonly limit?: number;
  } = {},
): History {
  const crews = options.crews === undefined ? null : new Set<unknown>(options.crews);
  const since = options.since ?? null;
  const selected = store.events({ kinds: MESSAGE_KINDS }).filter((event) => {
    if (since !== null && event.at < since) {
      return false;
    }
    if (crews === null || crews.has(event.actor.crew) || crews.has(event.payload.crew)) {
      return true;
    }
    const row =
      typeof event.payload.id === "string" ? messageRow(store, event.payload.id) : undefined;
    return crews.has(row?.from_crew) || crews.has(row?.to_crew);
  });
  const omitted = Math.max(0, selected.length - (options.limit ?? 1000));
  return {
    events: selected.slice(omitted).map((event) => ({
      actor: { crew: event.actor.crew, worker: event.actor.worker ?? null },
      at: event.at,
      detail: historyDetail(event),
      kind: event.kind,
      seq: event.seq,
    })),
    omitted,
  };
}
