// Message lifecycle over the store: sent, delivered on the recipient's own read, then handled,
// superseded or retained by the recipient. Every function trusts its `actor`; the CLI resolves it
// through the registry fence or marks an unbound sender explicitly. Native wakes are separate
// and never change message state.
import { isCanonicalUuid } from "../../core/ids.ts";
import type { Store } from "../db.ts";
import { RECORD_ID } from "../decisions/questions.ts";
import { canonicalJson, normalizeLinks, REF, sha256 } from "../eventCodec.ts";
import type { Cell, ProjectionRow } from "../projectionIndex.ts";
import { secretShape } from "../secrets.ts";
import {
  type Actor,
  ensure,
  type Json,
  type JsonObject,
  type LegacyOrigin,
  type MessageIntent,
  type MessageLink,
  type MessageState,
  type MessageTransfer,
  type MessageView,
  type Retention,
  ROLE,
  type StoredEvent,
  UNBOUND_MESSAGE_SENDER,
  type WorkRef,
} from "../types.ts";
import { checkRef } from "../work-records/work.ts";
import {
  messageDecision,
  type MessageDecisionInput,
  recordMessageDecision,
  verifiedSender,
} from "./decisions.ts";

/** Legacy message IDs keep their exact form; new sends use canonical UUIDs. */
export const MESSAGE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
export const MAX_BODY_BYTES = 1024 * 1024;
const OPEN: readonly MessageState[] = ["sent", "delivered", "retained"];

type Row = ProjectionRow;

function parse<T>(value: Cell | undefined): T {
  return JSON.parse((value as string | undefined) ?? "null") as T;
}

function bodyView(
  store: Pick<Store, "eventAt"> &
    Partial<Pick<Store, "legacyArchiveMetadata" | "messageBodyRetired">>,
  row: Row,
): Pick<MessageView, "body" | "bodyExpired" | "bodyArchived"> {
  const body = row.body as string;
  const original = body === "" ? store.eventAt(Number(row.sent_seq)) : undefined;
  if (original === undefined || original.payload.body !== undefined) {
    return { body };
  }
  if (store.messageBodyRetired?.(original.seq) === true) {
    return { bodyExpired: true };
  }
  const archive = store.legacyArchiveMetadata?.(original.seq);
  return {
    bodyExpired: true,
    ...(archive === undefined ? {} : { bodyArchived: archive.provenance }),
  };
}

function originalOf(row: Row) {
  return {
    bodySha256: row.body_sha256 as string,
    from: row.from_role as string,
    id: row.id as string,
    open: OPEN.includes(row.state as MessageState),
    sentSeq: Number(row.sent_seq),
    to: row.to_role as string,
  };
}

type Reader = Pick<Store, "index" | "event" | "eventAt"> &
  Partial<Pick<Store, "legacyArchiveMetadata" | "messageBodyRetired">>;

function rowView(
  store: Reader,
  row: Row,
  includeBody: boolean,
  includeDecisionEvidence = false,
): MessageView {
  const original = originalOf(row);
  const verified = verifiedSender(store, original);
  const decision = verified ? undefined : messageDecision(store, original, includeDecisionEvidence);
  const nullable = (key: string) => (row[key] as string | null) ?? null;
  return {
    bodySha256: row.body_sha256 as string,
    closedAt: nullable("closed_at"),
    createdAt: row.created_at as string,
    ...(decision === undefined ? {} : { decision }),
    deliveredAt: nullable("delivered_at"),
    evidence: parse<string[]>(row.evidence ?? "[]"),
    from: row.from_role as string,
    id: row.id as string,
    intent: row.intent as MessageIntent,
    legacy: row.legacy == null ? null : parse<LegacyOrigin | null>(row.legacy),
    links: parse<MessageLink[]>(row.links),
    retention: row.retention == null ? null : parse<Retention>(row.retention),
    senderVerification: verified ? "verified" : "unverified",
    state: row.state as MessageState,
    supersededBy: nullable("superseded_by"),
    to: row.to_role as string,
    ...(row.transfer == null ? {} : { transfer: parse<MessageTransfer>(row.transfer) }),
    unconfirmed: Number(row.unconfirmed) === 1,
    work: nullable("work"),
    worker: nullable("worker"),
    ...(includeBody ? bodyView(store, row) : {}),
  };
}

export function messageRow(store: Pick<Store, "index">, id: string): Row | undefined {
  return store.index.get("messages", [id]);
}

/** Message rows in original send order, optionally narrowed to a recipient and states. */
export function messageRows(
  store: Pick<Store, "index">,
  role: string | null,
  states?: readonly MessageState[],
): Row[] {
  return store.index
    .rows("messages")
    .filter(
      (row) =>
        (role === null || row.to_role === role) &&
        (states === undefined || states.includes(row.state as MessageState)),
    )
    .sort((a, b) => Number(a.sent_seq) - Number(b.sent_seq));
}

export interface SendInput {
  readonly id: string;
  readonly to: string;
  readonly intent: MessageIntent;
  readonly body: string;
  readonly links?: readonly MessageLink[];
}

export interface SendResult {
  readonly message: MessageView;
  /** The same ID with the same content was already stored; nothing was written. */
  readonly duplicate: boolean;
}

/**
 * Commit the original. The same ID with identical sender, recipient, intent, body and links is
 * an idempotent no-op; any difference is `id-conflict`. Bodies matching a secret shape are
 * refused with `secret-shaped-body`.
 */
export function sendMessage(store: Store, actor: Actor, input: SendInput): SendResult {
  const unbound =
    actor.role === UNBOUND_MESSAGE_SENDER && actor.nativeId === null && actor.worker === undefined;
  ensure(actor.role !== null && (unbound || ROLE.test(actor.role)), "invalid-actor");
  ensure(MESSAGE_ID.test(input.id), "invalid-id");
  ensure(ROLE.test(input.to), "invalid-role");
  ensure(input.intent === "queue" || input.intent === "unblock", "invalid-intent");
  ensure(typeof input.body === "string" && input.body !== "", "empty-body");
  ensure(Buffer.byteLength(input.body, "utf8") <= MAX_BODY_BYTES, "body-too-large");
  ensure(secretShape(input.body) === null, "secret-shaped-body");
  const links = normalizeLinks(input.links ?? []);
  const bodySha256 = sha256(input.body);
  const intent = unbound ? "queue" : input.intent;
  return store.transaction(() => {
    const existing = messageRow(store, input.id);
    if (existing !== undefined) {
      ensure(
        existing.from_role === actor.role &&
          existing.to_role === input.to &&
          existing.intent === intent &&
          existing.body_sha256 === bodySha256 &&
          canonicalJson(parse(existing.links)) === canonicalJson(links),
        "id-conflict",
      );
      return { duplicate: true, message: rowView(store, existing, false) };
    }
    const at = store.now();
    store.append({
      actor,
      at,
      key: `msg.sent:${input.id}`,
      kind: "msg.sent",
      payload: {
        body: input.body,
        bodySha256,
        createdAt: at,
        from: actor.role,
        id: input.id,
        intent,
        links: links as unknown as Json,
        to: input.to,
        worker: actor.worker ?? null,
      },
    });
    return { duplicate: false, message: rowView(store, messageRow(store, input.id)!, false) };
  });
}

export interface InboxResult {
  readonly role: string;
  /** Messages this read moved from `sent` to `delivered`. */
  readonly delivered: number;
  readonly messages: readonly MessageView[];
}

/**
 * The caller's undelivered and open messages (all of its messages with `all`). Undelivered ones
 * become `delivered` in one event, which also clears the caller's pending and outstanding wake.
 */
export function readInbox(
  store: Store,
  actor: Actor,
  options: { readonly all?: boolean; readonly includeBody?: boolean } = {},
): InboxResult {
  const role = actor.role;
  ensure(role !== null && ROLE.test(role), "invalid-actor");
  return store.transaction(() => {
    const rows = messageRows(store, role, options.all === true ? undefined : OPEN);
    const undelivered = rows.filter((row) => row.state === "sent").map((row) => row.id as string);
    const collected = rows
      .filter(
        (row) =>
          (row.state === "retained" || row.state === "delivered") &&
          isCanonicalUuid(actor.nativeId) &&
          actor.worker === undefined &&
          !collectedBy(store, row, role),
      )
      .map((row) => row.id as string);
    const wake = store.index.get("wake_state", [role]);
    let at: string | null = null;
    if (
      undelivered.length > 0 ||
      collected.length > 0 ||
      Number(wake?.pending ?? 0) === 1 ||
      wake?.outstanding != null
    ) {
      at = store.now();
      store.append({
        actor,
        at,
        key: `inbox.read:${role}:${store.head().seq}`,
        kind: "inbox.read",
        payload: { delivered: [...undelivered, ...collected], role },
      });
    }
    const messages = rows.map((row) =>
      rowView(
        store,
        row.state === "sent" && at !== null
          ? { ...row, delivered_at: at, state: "delivered" }
          : row,
        options.includeBody === true,
        true,
      ),
    );
    return { delivered: undelivered.length, messages, role };
  });
}

function recipientRow(store: Store, actor: Actor, id: string): Row {
  ensure(MESSAGE_ID.test(id), "invalid-id");
  const row = messageRow(store, id);
  ensure(row !== undefined, "missing");
  ensure(actor.role !== null && row.to_role === actor.role, "not-recipient");
  return row;
}

export interface CloseInput {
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
 * Atomically collect and close: `superseded` with `supersededBy`, else `handled`.
 * Repeating the same close is a no-op; any other change to a closed message is `already-closed`.
 */
export function closeMessage(
  store: Store,
  actor: Actor,
  id: string,
  input: CloseInput = {},
): WriteResult {
  const evidence = evidenceRefs(input.evidence ?? []);
  ensure(input.work === undefined || REF.test(input.work), "invalid-work");
  const state: MessageState = input.supersededBy === undefined ? "handled" : "superseded";
  return store.transaction(() => {
    const row = recipientRow(store, actor, id);
    const payload: JsonObject = {
      evidence,
      id,
      state,
      supersededBy: input.supersededBy ?? null,
      work: input.work ?? null,
    };
    if (row.state === "handled" || row.state === "superseded") {
      ensure(
        messageDecision(store, originalOf(row), false)?.status !== "declined",
        "message-declined",
      );
      ensure(
        row.transfer == null &&
          row.state === state &&
          ((row.work as string | null) ?? null) === payload.work &&
          ((row.superseded_by as string | null) ?? null) === payload.supersededBy &&
          canonicalJson(parse(row.evidence ?? "[]")) === canonicalJson(evidence),
        "already-closed",
      );
      return { duplicate: true, message: rowView(store, row, false) };
    }
    const original = originalOf(row);
    ensure(
      verifiedSender(store, original) ||
        messageDecision(store, original, false)?.status === "approved",
      "message-decision-required",
    );
    if (input.supersededBy !== undefined) {
      ensure(
        input.supersededBy !== id && messageRow(store, input.supersededBy) !== undefined,
        "invalid-superseded-by",
      );
    }
    collectOriginal(store, actor, row);
    store.append({ actor, key: `msg.closed:${id}`, kind: "msg.closed", payload });
    return { duplicate: false, message: rowView(store, messageRow(store, id)!, false) };
  });
}

export interface TransferInput {
  readonly kind: MessageTransfer["kind"];
  readonly ref: string;
  readonly evidence: readonly string[];
  readonly acceptance?: string;
}

export interface TransferAuthority {
  readonly registeredRoles: ReadonlySet<string>;
  readonly workOwner: (ref: WorkRef) => string;
}

function transferOwner(
  store: Store,
  authority: TransferAuthority,
  id: string,
  target: TransferInput,
): string {
  let owner;
  if (target.kind === "work") {
    const [repository, work, ...rest] = target.ref.split(":");
    ensure(
      repository !== undefined && work !== undefined && rest.length === 0,
      "invalid-transfer-target",
    );
    const ref = checkRef({ id: work, repository });
    owner = authority.workOwner(ref);
    const record = store.index.get("work", [repository, work]);
    const start = store.event(`work.started:${repository}:${work}`);
    ensure(
      record?.started_at != null &&
        record.finished_at == null &&
        record.owner === owner &&
        start?.kind === "work.started" &&
        start.actor.role === owner &&
        start.payload.owner === owner &&
        start.payload.id === work &&
        start.payload.repository === repository &&
        isCanonicalUuid(start.actor.nativeId) &&
        start.actor.worker === undefined,
      "message-transfer-target-not-live",
    );
  } else if (target.kind === "question") {
    ensure(RECORD_ID.test(target.ref), "invalid-transfer-target");
    const row = store.index.get("questions", [target.ref]);
    owner = row?.role;
    const opening = store.event(`question.opened:${target.ref}`);
    ensure(
      row?.state === "pending" &&
        opening?.kind === "question.opened" &&
        opening.actor.role === owner &&
        opening.payload.role === owner &&
        opening.payload.id === target.ref &&
        isCanonicalUuid(opening.actor.nativeId) &&
        opening.actor.worker === undefined,
      "message-transfer-target-not-live",
    );
  } else {
    ensure(MESSAGE_ID.test(target.ref) && target.ref !== id, "invalid-transfer-target");
    const row = messageRow(store, target.ref);
    ensure(
      row !== undefined &&
        OPEN.includes(row.state as MessageState) &&
        Number(row.unconfirmed) !== 1 &&
        verifiedSender(store, originalOf(row)) &&
        parse<MessageLink[]>(row.links).some(
          (link) => (link.kind === "reply" || link.kind === "message") && link.ref === id,
        ),
      "message-transfer-target-not-live",
    );
    owner = row.to_role;
  }
  ensure(
    typeof owner === "string" && authority.registeredRoles.has(owner),
    "message-transfer-owner-unregistered",
  );
  return owner;
}

/** Atomically close a collected original with its live destination and owner acceptance. */
export function transferMessage(
  store: Store,
  actor: Actor,
  authority: TransferAuthority,
  id: string,
  input: TransferInput,
): WriteResult {
  ensure(isCanonicalUuid(actor.nativeId) && actor.worker === undefined, "message-transfer-unbound");
  const evidence = evidenceRefs(input.evidence);
  ensure(evidence.length > 0, "message-transfer-evidence-required");
  ensure(input.acceptance === undefined || MESSAGE_ID.test(input.acceptance), "invalid-id");
  const target = { acceptance: input.acceptance ?? null, kind: input.kind, ref: input.ref };
  return store.transaction(() => {
    const row = recipientRow(store, actor, id);
    if (!OPEN.includes(row.state as MessageState)) {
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
    ensure(collectedBy(store, row, actor.role!), "message-collect-required");
    const original = originalOf(row);
    ensure(
      (Number(row.unconfirmed) !== 1 && verifiedSender(store, original)) ||
        messageDecision(store, original, false)?.status === "approved",
      "message-decision-required",
    );
    const owner = transferOwner(store, authority, id, input);
    if (owner !== actor.role) {
      verifyTransferAcceptance(store, actor.role!, owner, row, target);
    } else {
      ensure(target.acceptance === null, "unexpected-transfer-acceptance");
    }
    const transfer = { ...target, owner };
    const successor = input.kind === "message" ? input.ref : null;
    store.append({
      actor,
      key: `msg.closed:${id}`,
      kind: "msg.closed",
      payload: {
        evidence,
        id,
        state: successor === null ? "handled" : "superseded",
        supersededBy: successor,
        transfer,
        work: input.kind === "work" ? input.ref : null,
      },
    });
    return { duplicate: false, message: rowView(store, messageRow(store, id)!, false) };
  });
}

function collectedBy(store: Store, row: Row, role: string): boolean {
  const event = store.eventAt(Number(row.collected_seq));
  return (
    event?.actor.role === role &&
    event.payload.role === role &&
    ((event.kind === "inbox.read" &&
      Array.isArray(event.payload.delivered) &&
      event.payload.delivered.includes(row.id)) ||
      (event.kind === "msg.collected" && event.payload.id === row.id)) &&
    isCanonicalUuid(event.actor.nativeId) &&
    event.actor.worker === undefined
  );
}

/** Collect only this addressed original in the disposition's transaction. */
function collectOriginal(store: Store, actor: Actor, row: Row): boolean {
  const role = actor.role!;
  if (collectedBy(store, row, role)) {
    return false;
  }
  ensure(isCanonicalUuid(actor.nativeId) && actor.worker === undefined, "message-collect-required");
  const { duplicate } = store.append({
    actor,
    key: `msg.collected:${row.id!}`,
    kind: "msg.collected",
    payload: { id: row.id!, role },
  });
  ensure(!duplicate, "message-collect-required");
  return true;
}

function verifyTransferAcceptance(
  store: Store,
  recipient: string,
  owner: string,
  original: Row,
  target: Omit<MessageTransfer, "owner">,
): void {
  const row = target.acceptance === null ? undefined : messageRow(store, target.acceptance);
  ensure(
    row !== undefined &&
      row.id !== original.id &&
      row.id !== target.ref &&
      row.from_role === owner &&
      row.to_role === recipient &&
      Number(row.sent_seq) > Number(original.sent_seq) &&
      collectedBy(store, row, recipient),
    "message-transfer-acceptance-required",
  );
  const event = store.eventAt(Number(row.sent_seq));
  const links = parse<MessageLink[]>(row.links);
  ensure(
    event?.kind === "msg.sent" &&
      event.actor.role === owner &&
      isCanonicalUuid(event.actor.nativeId) &&
      event.actor.worker === undefined &&
      links.some(
        (link) => link.kind === "event-kind" && link.ref === "message-transfer-accepted",
      ) &&
      links.some((link) => link.kind === "message" && link.ref === original.id) &&
      links.some((link) => link.kind === target.kind && link.ref === target.ref) &&
      messageDecision(store, originalOf(row), false)?.status !== "declined",
    "message-transfer-acceptance-required",
  );
}

/** Record an attested prompt or its exact user reply as the bound recipient. */
export function decideMessage(
  store: Store,
  actor: Actor,
  id: string,
  input: MessageDecisionInput,
): WriteResult {
  return store.transaction(() => {
    const row = recipientRow(store, actor, id);
    ensure(
      row.state === "handled" || row.state === "superseded" || collectedBy(store, row, actor.role!),
      "message-collect-required",
    );
    const duplicate = recordMessageDecision(store, actor, originalOf(row), input);
    if (!duplicate && input.status === "declined") {
      // The existing close state is kept for readers predating decisions. The attached decision
      // is the reason for this close. Nothing requested in the original was handled.
      store.append({
        actor,
        key: `msg.closed:${id}`,
        kind: "msg.closed",
        payload: { evidence: [], id, state: "handled", supersededBy: null, work: null },
      });
    }
    return { duplicate, message: rowView(store, messageRow(store, id)!, false, true) };
  });
}

export interface RetainInput {
  readonly owner: string;
  readonly reason: string;
  readonly nextBoundary: string;
  readonly evidence?: readonly string[];
}

/** Retain the caller's own open message with an owner, reason and next review boundary. */
export function retainMessage(
  store: Store,
  actor: Actor,
  id: string,
  input: RetainInput,
): WriteResult {
  ensure(ROLE.test(input.owner), "invalid-owner");
  for (const value of [input.reason, input.nextBoundary]) {
    ensure(
      typeof value === "string" && value.trim() !== "" && value.length <= 1024,
      "invalid-retention",
    );
    ensure(secretShape(value) === null, "secret-shaped-body");
  }
  const evidence = input.evidence === undefined ? undefined : evidenceRefs(input.evidence);
  return store.transaction(() => {
    const row = recipientRow(store, actor, id);
    ensure(row.state !== "handled" && row.state !== "superseded", "already-closed");
    const current = row.retention == null ? null : parse<Retention>(row.retention);
    const collected = collectOriginal(store, actor, row);
    if (
      row.state === "retained" &&
      current?.owner === input.owner &&
      current.reason === input.reason &&
      current.nextBoundary === input.nextBoundary &&
      (evidence === undefined ||
        canonicalJson(parse(row.evidence ?? "[]")) === canonicalJson(evidence))
    ) {
      return { duplicate: !collected, message: rowView(store, messageRow(store, id)!, false) };
    }
    store.append({
      actor,
      key: `msg.retained:${id}:${store.head().seq}`,
      kind: "msg.retained",
      payload: {
        ...(evidence === undefined ? {} : { evidence }),
        id,
        nextBoundary: input.nextBoundary,
        owner: input.owner,
        reason: input.reason,
      },
    });
    return { duplicate: false, message: rowView(store, messageRow(store, id)!, false) };
  });
}

/** One message's metadata, without its body unless asked. */
export function messageStatus(store: Reader, id: string, includeBody = false): MessageView {
  ensure(MESSAGE_ID.test(id), "invalid-id");
  const row = messageRow(store, id);
  ensure(row !== undefined, "missing");
  return rowView(store, row, includeBody);
}

/** Read one exact original only when the caller's role may see its body. */
export function messageWithBody(
  store: Reader,
  viewer: string,
  id: string,
  readAll = false,
): MessageView {
  ensure(MESSAGE_ID.test(id), "invalid-id");
  const row = messageRow(store, id);
  ensure(row !== undefined, "missing");
  ensure(bodyVisibleTo(viewer, row.from_role, row.to_role, readAll), "message-not-visible");
  return rowView(store, row, true, viewer === row.to_role);
}

/** Messages in one recipient's inbox in the given states, oldest first. A review seam read. */
export function recipientMessages(
  store: Store,
  role: string,
  states: readonly MessageState[],
): MessageView[] {
  return messageRows(store, role, states).map((row) => rowView(store, row, false));
}

export const MESSAGE_KINDS = [
  "msg.sent",
  "msg.imported",
  "inbox.read",
  "msg.closed",
  "msg.collected",
  "msg.decision",
  "msg.retained",
];

export interface HistoryEntry {
  readonly seq: number;
  readonly kind: string;
  readonly at: string;
  readonly actor: { readonly role: string | null; readonly worker: string | null };
  readonly detail: JsonObject;
}

function bodyVisibleTo(
  viewer: string | null,
  from: unknown,
  to: unknown,
  readAll: boolean,
): boolean {
  return viewer !== null && (readAll || viewer === from || viewer === to);
}

/**
 * Senders and recipients appear by role. A body appears only to a `viewer` that is the message's
 * sender, its recipient or has workspace permission to read all bodies.
 */
function historyDetail(
  event: Pick<StoredEvent, "kind" | "payload">,
  viewer: string | null,
  readAll: boolean,
): JsonObject {
  const { payload } = event;
  if (event.kind === "msg.sent" || event.kind === "msg.imported") {
    if (bodyVisibleTo(viewer, payload.from, payload.to, readAll)) {
      return payload.body === undefined ? { ...payload, bodyExpired: true } : payload;
    }
    const rest: Record<string, Json> = { ...payload };
    delete rest.body;
    return rest;
  }
  if (event.kind === "msg.decision") {
    const { bodySha256, id, promptId, status } = payload;
    return {
      bodySha256: bodySha256 ?? null,
      id: id ?? null,
      promptId: promptId ?? null,
      status: status ?? null,
    };
  }
  return payload;
}

/**
 * Message events in seq order, optionally touching one role (as sender, recipient, reader or
 * actor) and at or after `since`, at most `limit` of them. `viewer` is the fenced caller's role
 * when bodies were asked for; it sees only the bodies `historyDetail` allows.
 */
export function messageHistory(
  store: Store,
  options: {
    readonly role?: string;
    readonly since?: string;
    readonly limit?: number;
    readonly viewer?: string;
    readonly readAll?: boolean;
  } = {},
): HistoryEntry[] {
  return historyQuery(
    store,
    MESSAGE_KINDS,
    options.role ?? null,
    options.since ?? null,
    options.limit ?? 1000,
    options.viewer ?? null,
    options.readAll ?? false,
  );
}

function historyQuery(
  store: Store,
  kinds: readonly string[],
  role: string | null,
  since: string | null,
  limit: number,
  viewer: string | null,
  readAll: boolean,
): HistoryEntry[] {
  return store
    .events({ kinds })
    .filter((event) => {
      if (since !== null && event.at < since) {
        return false;
      }
      if (role === null || event.actor.role === role || event.payload.role === role) {
        return true;
      }
      const row =
        typeof event.payload.id === "string" ? messageRow(store, event.payload.id) : undefined;
      return row?.from_role === role || row?.to_role === role;
    })
    .slice(0, limit)
    .map((event) => ({
      actor: { role: event.actor.role, worker: event.actor.worker ?? null },
      at: event.at,
      detail: historyDetail(event, viewer, readAll),
      kind: event.kind,
      seq: event.seq,
    }));
}

export interface ExportResult {
  readonly since: string;
  /** Messages sent after `since`, with bodies, for re-recording under their original IDs. */
  readonly messages: readonly JsonObject[];
  /** Metadata for expired originals whose bodies cannot be re-recorded. */
  readonly expiredMessages?: readonly JsonObject[];
  /** Closes and retentions recorded after `since`, for the recipients to re-record. */
  readonly closes: readonly JsonObject[];
}

/** Sends, closes and retentions recorded after `since`, in seq order. Imports are excluded. */
export function exportSince(store: Store, since: string): ExportResult {
  const rows = store.events({ kinds: ["msg.sent", "msg.closed", "msg.retained"] });
  const messages: JsonObject[] = [];
  const expiredMessages: JsonObject[] = [];
  const closes: JsonObject[] = [];
  for (const row of rows) {
    if (row.at <= since) {
      continue;
    }
    const { payload } = row;
    if (row.kind === "msg.sent") {
      const entry = { ...payload, at: row.at, seq: Number(row.seq) };
      if (payload.body === undefined) {
        expiredMessages.push({ ...entry, bodyExpired: true });
      } else {
        messages.push(entry);
      }
    } else {
      closes.push({
        ...payload,
        actor: row.actor.role,
        at: row.at,
        kind: row.kind,
        seq: row.seq,
      });
    }
  }
  return { closes, ...(expiredMessages.length > 0 ? { expiredMessages } : {}), messages, since };
}
