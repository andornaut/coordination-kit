// Messages over the store: sent to a crew, an item, one session or every session of a crew, taken
// by the session that reads it with `msg inbox`, then closed by any session of the crew or the
// operator. Every function trusts its `actor`; the CLI resolves it from the calling session, an
// explicit sender, or the operator. Wakes are separate and never change message state.
import { isCanonicalUuid } from "../../core/ids.ts";
import type { Store } from "../db.ts";
import { RECORD_ID, requireMessageAnswer } from "../decisions/questions.ts";
import { canonicalJson, normalizeLinks, REF, sha256 } from "../eventCodec.ts";
import type { Cell, ProjectionRow } from "../projectionIndex.ts";
import { secretShape } from "../secrets.ts";
import { isOperator, type SessionActor, systemSender } from "../sessions/identity.ts";
import {
  type Actor,
  CREW,
  ensure,
  type Json,
  type JsonObject,
  type MessageLink,
  type MessageState,
  type MessageTransfer,
  type MessageView,
  type StoredEvent,
  type WorkRef,
} from "../types.ts";
import { checkRef } from "../work-records/work.ts";
import { isOpenMessageState, OPEN_MESSAGE_STATES } from "./states.ts";

export const MAX_BODY_BYTES = 1024 * 1024;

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

function rowView(store: Reader, row: Row, includeBody: boolean): MessageView {
  const { conversation, verified } = verifiedSender(store, row);
  const nullable = (key: string) => (row[key] as string | null) ?? null;
  return {
    bodySha256: row.body_sha256 as string,
    broadcast: row.recipients != null,
    closedAt: nullable("closed_at"),
    createdAt: row.created_at as string,
    evidence: parse<string[]>(row.evidence ?? "[]"),
    from: row.from_crew as string,
    fromConversation: conversation,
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
    ...(row.transfer == null ? {} : { transfer: parse<MessageTransfer>(row.transfer) }),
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

export interface SendInput {
  readonly id: string;
  /** The crew's address. */
  readonly to: string;
  readonly body: string;
  readonly links?: readonly MessageLink[];
  /** The one session of the crew it is for. */
  readonly session?: string;
  /** The `APP:WORK_ID` item of the crew it is for. */
  readonly item?: string;
  /** The sessions of the crew that each take a broadcast. */
  readonly broadcast?: readonly string[];
}

export interface SendResult {
  readonly message: MessageView;
  /** The sender already stored this ID for the same recipient; nothing was written. */
  readonly duplicate: boolean;
}

/**
 * Commit the message from `actor.crew`. The same ID again from the same sender to the same crew,
 * session and item returns the stored message, whatever the new body and links (the first write
 * wins); any other reuse is `id-conflict`. Bodies matching a secret shape are refused with
 * `secret-shaped-body`.
 */
export function sendMessage(store: Store, actor: Actor, input: SendInput): SendResult {
  ensure(actor.crew !== null && CREW.test(actor.crew), "invalid-actor");
  ensure(isCanonicalUuid(input.id), "invalid-id");
  ensure(CREW.test(input.to), "invalid-crew");
  return store.transaction(() => {
    const existing = messageRow(store, input.id);
    if (existing !== undefined) {
      ensure(
        existing.from_crew === actor.crew &&
          existing.to_crew === input.to &&
          (existing.session ?? null) === (input.session ?? null) &&
          (existing.item ?? null) === (input.item ?? null) &&
          (existing.recipients != null) === (input.broadcast !== undefined),
        "id-conflict",
      );
      return { duplicate: true, message: rowView(store, existing, false) };
    }
    ensure(typeof input.body === "string" && input.body !== "", "empty-body");
    ensure(Buffer.byteLength(input.body, "utf8") <= MAX_BODY_BYTES, "body-too-large");
    ensure(secretShape(input.body) === null, "secret-shaped-body");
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
        id: input.id,
        links: links as unknown as Json,
        to: input.to,
        ...(input.session === undefined ? {} : { session: input.session }),
        ...(input.item === undefined ? {} : { item: input.item }),
        ...(input.broadcast === undefined ? {} : { broadcast: [...input.broadcast] }),
      },
    });
    return { duplicate: false, message: rowView(store, messageRow(store, input.id)!, false) };
  });
}

/** The crew's sessions in joining order, and whether each runs: true, false or null if unknown. */
export interface CrewState {
  readonly sessions: readonly string[];
  readonly running: ReadonlyMap<string, boolean | null>;
}

/**
 * Whether session `name` runs, or may run. A session the caller's snapshot of the crew lacks may
 * run: it joined after the snapshot was read.
 */
function mayRun(crew: CrewState, name: string | null): boolean {
  return name !== null && crew.running.get(name) !== false;
}

/**
 * Whether the open message is offered to `caller`. A broadcast is offered to each recipient that
 * has not taken it, a message to one session to that session. Any other message stays with the
 * session that took it while that session may run. Else it is offered to its addressee, the item's
 * assignee or else the lead, and when the addressee does not run, to the longest-joined session
 * that may run.
 */
function offered(store: Reader, row: Row, caller: string, crew: CrewState): boolean {
  if (row.recipients != null) {
    return parse<string[]>(row.recipients).includes(caller);
  }
  if (row.session != null) {
    return row.session === caller;
  }
  const holder = (row.taken_by as string | null) ?? null;
  if (holder === caller || mayRun(crew, holder)) {
    return holder === caller;
  }
  const addressee =
    (row.item == null ? null : itemAssignee(store, row.item as string)) ?? crew.sessions[0];
  if (addressee === caller || mayRun(crew, addressee ?? null)) {
    return addressee === caller;
  }
  return crew.sessions.find((name) => name === caller || mayRun(crew, name)) === caller;
}

/** The session an `APP:WORK_ID` item is assigned to, or null. */
export function itemAssignee(store: Pick<Store, "index">, item: string): string | null {
  const at = item.indexOf(":");
  const row = store.index.get("work", [item.slice(0, at), item.slice(at + 1)]);
  return (row?.assignee as string | null | undefined) ?? null;
}

export interface InboxResult {
  readonly crew: string;
  readonly session: string;
  /** The messages the caller has, with their bodies. */
  readonly messages: readonly MessageView[];
  /** The crew's other open messages, without their bodies. */
  readonly others: readonly MessageView[];
}

/**
 * Take the messages offered to the calling session in one event, which also clears a wake that
 * went to it, and list them with their bodies beside the crew's other open messages. With `peek`
 * nothing is recorded.
 */
export function takeInbox(
  store: Store,
  actor: SessionActor,
  members: CrewState,
  peek = false,
): InboxResult {
  const { crew, session } = actor;
  return store.transaction(() => {
    const open = messageRows(store, crew, OPEN_MESSAGE_STATES);
    const mine = open.filter((row) => offered(store, row, session, members));
    const taking = mine.filter((row) => row.taken_by !== session).map((row) => row.id as string);
    const wake = store.index.get("wake_state", [crew]);
    const woken =
      wake?.outstanding != null &&
      store.index.get("wakes", [wake.outstanding])?.session === session;
    if (!peek && (taking.length > 0 || woken)) {
      store.append({
        actor,
        key: `msg.taken:${session}:${store.head().seq}`,
        kind: "msg.taken",
        payload: { crew, messages: taking, session },
      });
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

/** A message to the caller's crew; the operator may act on any crew's message. */
function recipientRow(store: Store, actor: Actor, id: string): Row {
  ensure(isCanonicalUuid(id), "invalid-id");
  const row = messageRow(store, id);
  ensure(row !== undefined, "missing");
  ensure(isOperator(actor) || row.to_crew === actor.crew, "not-recipient");
  return row;
}

/**
 * Close the open message `row`, keyed by its open cycle since `msg.returned` can reopen a closed
 * message. A key already used leaves the message open: `message-close-conflict`, not success.
 */
function appendClose(store: Store, actor: Actor, row: Row, payload: JsonObject): WriteResult {
  const id = row.id as string;
  store.append({
    actor,
    key: `msg.closed:${id}:${String(row.updated_seq)}`,
    kind: "msg.closed",
    payload,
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

function evidenceRefs(input: readonly string[]): string[] {
  const evidence = [...new Set(input)].sort();
  ensure(
    evidence.every((ref) => REF.test(ref)),
    "invalid-evidence",
  );
  return evidence;
}

/**
 * Close a message, taken or not. Repeating the same close is a no-op; any other change to a closed
 * message is `already-closed`.
 */
export function closeMessage(
  store: Store,
  actor: Actor,
  id: string,
  input: CloseInput = {},
): WriteResult {
  const evidence = evidenceRefs([
    ...(input.evidence ?? []),
    ...(input.question === undefined ? [] : [`question:${input.question}`]),
  ]);
  ensure(input.work === undefined || REF.test(input.work), "invalid-work");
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
        row.transfer == null &&
          ((row.work as string | null) ?? null) === payload.work &&
          ((row.superseded_by as string | null) ?? null) === payload.supersededBy &&
          canonicalJson(parse(row.evidence ?? "[]")) === canonicalJson(evidence),
        "already-closed",
      );
      return { duplicate: true, message: rowView(store, row, false) };
    }
    if (input.supersededBy !== undefined) {
      ensure(
        input.supersededBy !== id && messageRow(store, input.supersededBy) !== undefined,
        "invalid-superseded-by",
      );
    }
    return appendClose(store, actor, row, payload);
  });
}

export interface TransferInput {
  readonly kind: MessageTransfer["kind"];
  readonly ref: string;
  readonly evidence: readonly string[];
  readonly acceptance?: string;
}

interface TransferAuthority {
  readonly registeredCrews: ReadonlySet<string>;
  readonly workOwner: (ref: WorkRef, store: Store) => string | { owner: string; ref: WorkRef };
}

function transferOwner(
  store: Store,
  authority: TransferAuthority,
  id: string,
  target: TransferInput,
): string {
  let owner;
  if (target.kind === "work") {
    const [requestedRepository, work, ...rest] = target.ref.split(":");
    ensure(
      requestedRepository !== undefined && work !== undefined && rest.length === 0,
      "invalid-transfer-target",
    );
    const ref = checkRef({ id: work, repository: requestedRepository });
    const resolved = authority.workOwner(ref, store);
    owner = typeof resolved === "string" ? resolved : resolved.owner;
    const { repository } = typeof resolved === "string" ? ref : resolved.ref;
    // Liveness is the item's state, whoever started it: the owner, another crew or the operator.
    const record = store.index.get("work", [repository, work]);
    ensure(
      record?.started_at != null && record.finished_at == null && record.owner === owner,
      "message-transfer-target-not-live",
    );
  } else if (target.kind === "question") {
    ensure(RECORD_ID.test(target.ref), "invalid-transfer-target");
    const row = store.index.get("questions", [target.ref]);
    owner = row?.crew;
    const opening = store.event(`question.opened:${target.ref}`);
    ensure(
      row?.state === "pending" &&
        opening?.kind === "question.opened" &&
        opening.actor.crew === owner &&
        opening.payload.crew === owner &&
        opening.payload.id === target.ref,
      "message-transfer-target-not-live",
    );
  } else {
    ensure(isCanonicalUuid(target.ref) && target.ref !== id, "invalid-transfer-target");
    const row = messageRow(store, target.ref);
    ensure(
      row !== undefined &&
        isOpenMessageState(row.state) &&
        parse<MessageLink[]>(row.links).some(
          (link) => (link.kind === "reply" || link.kind === "message") && link.ref === id,
        ),
      "message-transfer-target-not-live",
    );
    owner = row.to_crew;
  }
  ensure(
    typeof owner === "string" && authority.registeredCrews.has(owner),
    "message-transfer-owner-unregistered",
  );
  return owner;
}

/** Atomically close a taken message with its live destination and owner acceptance. */
export function transferMessage(
  store: Store,
  actor: Actor,
  authority: TransferAuthority,
  id: string,
  input: TransferInput,
): WriteResult {
  const evidence = evidenceRefs(input.evidence);
  ensure(evidence.length > 0, "message-transfer-evidence-required");
  ensure(input.acceptance === undefined || isCanonicalUuid(input.acceptance), "invalid-id");
  const target = { acceptance: input.acceptance ?? null, kind: input.kind, ref: input.ref };
  return store.transaction(() => {
    const row = recipientRow(store, actor, id);
    if (!isOpenMessageState(row.state)) {
      const previous = row.transfer == null ? null : parse<MessageTransfer>(row.transfer);
      ensure(
        previous !== null &&
          previous.acceptance === target.acceptance &&
          previous.kind === target.kind &&
          previous.ref === target.ref &&
          canonicalJson(parse(row.evidence ?? "[]")) === canonicalJson(evidence),
        "already-closed",
      );
      return { duplicate: true, message: rowView(store, row, false) };
    }
    const recipient = row.to_crew as string;
    ensure(row.taken_seq != null, "message-not-taken");
    const owner = transferOwner(store, authority, id, input);
    if (owner !== recipient) {
      verifyTransferAcceptance(store, recipient, owner, row, target);
    } else {
      ensure(target.acceptance === null, "unexpected-transfer-acceptance");
    }
    const transfer = { ...target, owner };
    const successor = input.kind === "message" ? input.ref : null;
    return appendClose(store, actor, row, {
      evidence,
      id,
      supersededBy: successor,
      transfer,
      work: input.kind === "work" ? input.ref : null,
    });
  });
}

function verifyTransferAcceptance(
  store: Store,
  recipient: string,
  owner: string,
  message: Row,
  target: Omit<MessageTransfer, "owner">,
): void {
  const row = target.acceptance === null ? undefined : messageRow(store, target.acceptance);
  ensure(
    row !== undefined &&
      row.id !== message.id &&
      row.id !== target.ref &&
      row.from_crew === owner &&
      row.to_crew === recipient &&
      Number(row.sent_seq) > Number(message.sent_seq) &&
      row.taken_seq != null,
    "message-transfer-acceptance-required",
  );
  const event = store.eventAt(Number(row.sent_seq));
  const links = parse<MessageLink[]>(row.links);
  ensure(
    event?.kind === "msg.sent" &&
      event.actor.crew === owner &&
      event.payload.id === row.id &&
      event.payload.from === owner &&
      event.payload.to === recipient &&
      links.some(
        (link) => link.kind === "event-kind" && link.ref === "message-transfer-accepted",
      ) &&
      links.some((link) => link.kind === "message" && link.ref === message.id) &&
      links.some((link) => link.kind === target.kind && link.ref === target.ref),
    "message-transfer-acceptance-required",
  );
}

/** One message's metadata, without its body. */
export function messageStatus(store: Reader, id: string): MessageView {
  ensure(isCanonicalUuid(id), "invalid-id");
  const row = messageRow(store, id);
  ensure(row !== undefined, "missing");
  return rowView(store, row, false);
}

/** Read one exact message with its body, for any caller, without recording delivery. */
export function messageWithBody(store: Reader, id: string): MessageView {
  ensure(isCanonicalUuid(id), "invalid-id");
  const row = messageRow(store, id);
  ensure(row !== undefined, "missing");
  return rowView(store, row, true);
}

export const MESSAGE_KINDS = ["msg.sent", "msg.taken", "msg.closed"];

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

/**
 * Message events in seq order, optionally touching one of `crews` (as sender, recipient, reader
 * or actor) and at or after `since`, at most `limit` of them.
 */
export function messageHistory(
  store: Store,
  options: {
    readonly crews?: readonly string[];
    readonly since?: string;
    readonly limit?: number;
  } = {},
): HistoryEntry[] {
  const crews = options.crews === undefined ? null : new Set<unknown>(options.crews);
  const since = options.since ?? null;
  return store
    .events({ kinds: MESSAGE_KINDS })
    .filter((event) => {
      if (since !== null && event.at < since) {
        return false;
      }
      if (crews === null || crews.has(event.actor.crew) || crews.has(event.payload.crew)) {
        return true;
      }
      const row =
        typeof event.payload.id === "string" ? messageRow(store, event.payload.id) : undefined;
      return crews.has(row?.from_crew) || crews.has(row?.to_crew);
    })
    .slice(0, options.limit ?? 1000)
    .map((event) => ({
      actor: { crew: event.actor.crew, worker: event.actor.worker ?? null },
      at: event.at,
      detail: historyDetail(event),
      kind: event.kind,
      seq: event.seq,
    }));
}

/**
 * After `session`'s conversation changes to `conversation`, by /clear or `session rebind`, return
 * the newest message sent to that session alone to `sent`, closed or not, so the new conversation
 * takes it with its first `msg inbox`. Once per change: the event is keyed by the new conversation.
 */
export function returnSessionMessage(store: Store, session: string, conversation: string): void {
  const key = `msg.returned:${session}:${conversation}`;
  store.transaction(() => {
    const newest = store.index
      .rows("messages")
      .filter((row) => row.session === session && row.recipients == null)
      .sort((a, b) => Number(b.sent_seq) - Number(a.sent_seq))[0];
    if (newest !== undefined && store.event(key) === undefined) {
      store.append({
        actor: { conversation: null, crew: null },
        key,
        kind: "msg.returned",
        payload: { conversation, message: newest.id as string, session },
      });
    }
  });
}
