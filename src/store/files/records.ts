// Immutable role-owned views of the verified event stream. The journal remains complete when
// ownership is unavailable. A projection never assigns a worker from an attribution label. The
// operator and the watchdog are recorded actors outside the registry: their own records sit under
// their reserved role keys, and the operator's actions on another owner's record under that owner.
// A declared `msg send --from` sender, configured or not, owns its originals under its own key.
import { OPERATOR, WATCHDOG } from "../../core/address.ts";
import { payloadText as text } from "../eventCodec.ts";
import { handoffHoldId } from "../projections/handoffs.ts";
import { hasRecordedPolicyIssuer, policyHoldAsHold } from "../projections/policyHolds.ts";
import { WORK_KINDS } from "../projections/work.ts";
import { PROJECT_TASK_KINDS } from "../projects/tasks.ts";
import { isRecordedOperator } from "../sessions/identity.ts";
import { type Json, type JsonObject, ROLE, type StoredEvent, StoreError } from "../types.ts";
import { UPGRADE_KIND } from "../upgrade.ts";
import type { FileRecord } from "./journal.ts";

interface MessageOwnership {
  readonly sender: string | null;
  readonly recipient: string | null;
}

interface FileRecordContext {
  readonly registeredRoles: ReadonlySet<string>;
  /** Every role key the configuration declares, registered or not. */
  readonly configuredRoles?: ReadonlySet<string>;
  /** Lookups supply ownership from preceding committed events when projecting a batch. */
  readonly messageOwner?: (id: string) => MessageOwnership | null;
  readonly questionOwner?: (id: string) => string | null;
  readonly holdOwner?: (id: string) => string | null;
  readonly requestOwner?: (id: string) => string | null;
  readonly workOwner?: (repository: string, id: string) => string | null;
}

/** The historical runner role of review briefs, runner events and reminders. */
const DELIVERY_KIT = "delivery-kit";

const RECORD_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const WORK_EVENTS: ReadonlySet<string> = new Set(WORK_KINDS);
const QUESTION_EVENTS = new Set([
  "question.opened",
  "question.native-linked",
  "question.native-reasked",
  "question.answer-recorded",
  "question.answer-work",
  "question.answered",
  "question.cancelled",
  "question.projection",
]);
const WAKE_EVENTS = new Set([
  "notice.consumed",
  "notice.released",
  "wake.claimed",
  "wake.coalesced",
  "wake.completed",
  "wake.guarded",
  "wake.rearmed",
]);

/** Encode record IDs losslessly and keep every filename below the filesystem name limit. */
function recordId(id: string | null): string | null {
  if (id === null || !RECORD_ID.test(id)) {
    return null;
  }
  const encoded = encodeURIComponent(id);
  if (encoded.length <= 235) {
    return encoded;
  }
  // The marker cannot be produced by a valid ID. Distinct leaf and directory prefixes keep
  // chunks invertible without creating a possible file/directory collision.
  const chunks = encoded.match(/(?:%[0-9A-F]{2}|[^%]){1,75}/g)!;
  const segments = chunks.map(
    (chunk, index) => `${index + 1 === chunks.length ? "z" : "x"}${chunk}`,
  );
  return ["%7E", ...segments].join("/");
}

export { recordId as fileRecordId };

function registered(context: FileRecordContext | undefined, input: string | null): string | null {
  return input !== null && ROLE.test(input) && context?.registeredRoles.has(input) === true
    ? input
    : null;
}

/** An actor with a reserved identity: the operator or the watchdog, with no native ID or worker. */
function reservedActor(event: StoredEvent): boolean {
  const { nativeId, role, worker } = event.actor;
  return (role === OPERATOR || role === WATCHDOG) && nativeId === null && worker === undefined;
}

/**
 * A sender that names itself without a session: a `msg send --from` label, which need not be
 * configured or registered. Its originals sit under its own role key.
 */
function declaredSender(event: StoredEvent, from: string | null): string | null {
  const { nativeId, role, worker } = event.actor;
  return from !== null &&
    ROLE.test(from) &&
    role === from &&
    nativeId === null &&
    worker === undefined
    ? from
    : null;
}

function configured(context: FileRecordContext | undefined, role: string | null): role is string {
  return role !== null && ROLE.test(role) && context?.configuredRoles?.has(role) === true;
}

/**
 * The record's owner when the event's actor may write it: the owner itself, registered or
 * reserved, or the operator acting on a registered or configured owner's record.
 */
function actorOwner(
  context: FileRecordContext | undefined,
  event: StoredEvent,
  owner: string | null,
): string | null {
  if (owner === null) {
    return null;
  }
  if (event.actor.role === owner) {
    return registered(context, owner) ?? (reservedActor(event) ? owner : null);
  }
  if (event.actor.role !== OPERATOR || !reservedActor(event)) {
    return null;
  }
  return configured(context, owner) ? owner : registered(context, owner);
}

function roleRecord(
  _context: FileRecordContext | undefined,
  event: StoredEvent,
  owner: string,
  suffix: string,
  payload: JsonObject = event.payload,
): FileRecord {
  return {
    data: eventData(event, payload),
    path: `roles/${encodeURIComponent(owner)}/${suffix}`,
  };
}

function eventData(event: StoredEvent, payload: JsonObject = event.payload): JsonObject {
  return {
    actor: {
      nativeId: event.actor.nativeId,
      role: event.actor.role,
      ...(event.actor.worker === undefined ? {} : { worker: event.actor.worker }),
    },
    at: event.at,
    hash: event.hash,
    key: event.key,
    kind: event.kind,
    payload,
    prevHash: event.prevHash,
    seq: event.seq,
  };
}

function quarantine(event: StoredEvent, reason: string, part?: JsonObject): FileRecord {
  return {
    data: {
      ...eventData(event, part),
      quarantine: reason,
    },
    path: `legacy/quarantine/${event.seq}.json`,
  };
}

interface Owners {
  readonly messages: Map<string, MessageOwnership>;
  readonly questions: Map<string, string | null>;
  readonly holds: Map<string, string | null>;
  readonly requests: Map<string, string | null>;
  readonly work: Map<string, string | null>;
}

function lookup<T>(
  seen: ReadonlyMap<string, T | null>,
  key: string,
  previous: () => T | null | undefined,
): T | null {
  return (seen.has(key) ? seen.get(key) : previous()) ?? null;
}

function disposition(
  context: FileRecordContext | undefined,
  event: StoredEvent,
  recipient: string,
  pathId: string,
  payload: JsonObject,
): FileRecord {
  return roleRecord(
    context,
    event,
    recipient,
    `messages/dispositions/${pathId}/${event.seq}.json`,
    payload,
  );
}

function originalMessage(
  context: FileRecordContext | undefined,
  owners: Owners,
  event: StoredEvent,
  id: string,
  pathId: string,
): FileRecord[] {
  const { payload } = event;
  const imported = event.kind === "msg.imported";
  const from = text(payload, "from");
  const to = text(payload, "to");
  const sender = imported
    ? registered(context, from)
    : (actorOwner(context, event, from) ?? declaredSender(event, from));
  const recipient = registered(context, to);
  if (owners.messages.has(id)) {
    throw new StoreError("filesystem-record-conflict");
  }
  // Sender provenance selects the original's evidence path. The declared recipient
  // independently owns its delivery and dispositions.
  owners.messages.set(id, { recipient, sender });
  const original =
    sender === null
      ? quarantine(event, "message-sender-unverified")
      : roleRecord(context, event, sender, `messages/originals/${pathId}.json`);
  if (recipient === null) {
    return sender === null
      ? [original]
      : [original, quarantine(event, "message-recipient-unverified", { id, to })];
  }
  const record: Record<string, Json> = imported ? { ...payload } : { from, id, state: "sent", to };
  delete record.body;
  return [original, disposition(context, event, recipient, pathId, record)];
}

function inboxRead(
  context: FileRecordContext | undefined,
  owners: Owners,
  event: StoredEvent,
): FileRecord[] {
  const role = actorOwner(context, event, text(event.payload, "role"));
  const exact = event.kind === "msg.collected";
  const delivered = exact ? [event.payload.id ?? null] : event.payload.delivered;
  if (role === null || !Array.isArray(delivered)) {
    return [quarantine(event, "inbox-recipient-unverified")];
  }
  const records: FileRecord[] = [];
  const confirmed = new Set<string>();
  const unresolved: Json[] = [];
  for (const id of delivered as readonly Json[]) {
    if (typeof id === "string") {
      const pathId = recordId(id);
      if (
        pathId !== null &&
        lookup(owners.messages, id, () => context?.messageOwner?.(id))?.recipient === role
      ) {
        if (!confirmed.has(id)) {
          confirmed.add(id);
          records.push(disposition(context, event, role, pathId, { id, state: "delivered" }));
        }
        continue;
      }
    }
    unresolved.push(id);
  }
  records.push(
    roleRecord(context, event, role, `inbox/reads/${event.seq}.json`, {
      delivered: [...confirmed],
      ...(exact ? { partial: true } : {}),
      role,
    }),
  );
  if (unresolved.length > 0) {
    records.push(quarantine(event, "inbox-original-unverified", { delivered: unresolved, role }));
  }
  return records;
}

/**
 * A handoff hold `handoff ready ADDRESS` set for another role: any recorded session or the
 * operator may recover a role whose source session has ended.
 */
function recoveredHandoffHold(event: StoredEvent, id: string, role: string | null): boolean {
  const handoff = text(event.payload, "handoff");
  return (
    handoff !== null &&
    role !== null &&
    handoffHoldId(handoff, role) === id &&
    isRecordedOperator(event.actor)
  );
}

function regularHoldOwner(
  context: FileRecordContext | undefined,
  owners: Owners,
  event: StoredEvent,
  id: string,
): string | null {
  if (event.kind === "hold.set") {
    const role = text(event.payload, "role");
    const owner = recoveredHandoffHold(event, id, role)
      ? registered(context, role)
      : actorOwner(context, event, role);
    owners.holds.set(id, owner);
    return owner;
  }
  if (event.kind === "hold.imported") {
    const owner = registered(context, text(event.payload, "owner"));
    owners.holds.set(id, owner);
    return owner;
  }
  if (event.kind === "hold.policy-set") {
    const owner = registered(context, policyHoldAsHold(event.payload, event.actor.role).role);
    owners.holds.set(id, owner);
    return owner;
  }
  const owner = lookup(owners.holds, id, () => context?.holdOwner?.(id));
  return owner === OPERATOR || owner === WATCHDOG ? owner : registered(context, owner);
}

function workRecord(
  context: FileRecordContext | undefined,
  owners: Owners,
  event: StoredEvent,
  id: string,
  pathId: string,
): FileRecord {
  const repository = text(event.payload, "repository");
  const pathRepository = recordId(repository);
  if (repository === null || pathRepository === null) {
    return quarantine(event, "work-repository-unverified");
  }
  const key = JSON.stringify([repository, id]);
  const known = lookup(owners.work, key, () => context?.workOwner?.(repository, id));
  const declared = text(event.payload, "owner");
  let owner: string | null;
  switch (event.kind) {
    case "work.started":
    case "work.finished":
      owner = actorOwner(context, event, declared);
      if (owner !== null) {
        owners.work.set(key, owner);
      }
      break;
    case "work.retained":
      owner = registered(context, known ?? declared);
      break;
    default:
      owner =
        event.payload.source === "approval-ledger"
          ? registered(context, known)
          : actorOwner(context, event, known ?? event.actor.role);
      break;
  }
  return owner === null
    ? quarantine(event, "work-owner-unverified")
    : roleRecord(context, event, owner, `work/${pathRepository}/${pathId}/${event.seq}.json`);
}

function questionRecords(
  context: FileRecordContext | undefined,
  owners: Owners,
  event: StoredEvent,
  id: string,
  pathId: string,
): FileRecord[] {
  const declared = text(event.payload, "role");
  const expected =
    event.kind === "question.opened"
      ? declared
      : lookup(owners.questions, id, () => context?.questionOwner?.(id));
  const owner = actorOwner(context, event, expected);
  if (event.kind === "question.opened") {
    owners.questions.set(id, owner);
  }
  if (owner === null || (declared !== null && declared !== owner)) {
    return [quarantine(event, "question-owner-unverified")];
  }
  const records = [roleRecord(context, event, owner, `questions/${pathId}/${event.seq}.json`)];
  if (event.kind === "question.answered") {
    const work = recordId(text(event.payload, "work"));
    const { n } = event.payload;
    if (work === null || typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
      records.push(quarantine(event, "decision-reference-unverified"));
    } else {
      records.push(roleRecord(context, event, owner, `decisions/${work}/D${n}/${event.seq}.json`));
    }
  }
  return records;
}

function coordinatorRecord(event: StoredEvent, directory: string): FileRecord {
  return { data: eventData(event), path: `coordinator/${directory}/${event.seq}.json` };
}

function eventRecords(
  context: FileRecordContext | undefined,
  owners: Owners,
  event: StoredEvent,
): FileRecord[] {
  const { kind, payload } = event;
  const id = text(payload, "id");
  const pathId = recordId(id);
  const sequence = `${event.seq}.json`;
  if (kind === "inbox.read" || kind === "msg.collected") {
    return inboxRead(context, owners, event);
  }
  if (kind === "session.started" || WAKE_EVENTS.has(kind)) {
    const role = text(payload, "role");
    const owner =
      kind === "session.started" ? actorOwner(context, event, role) : registered(context, role);
    return owner === null
      ? [quarantine(event, "session-or-wake-role-unverified")]
      : [
          roleRecord(
            context,
            event,
            owner,
            `${kind === "session.started" ? "sessions" : "inbox/wakes"}/${sequence}`,
          ),
        ];
  }
  if (kind === "review.brief" || kind === "bus.complete" || kind === "bus.event") {
    return event.actor.role === DELIVERY_KIT
      ? [coordinatorRecord(event, kind === "review.brief" ? "reviews" : "delivery")]
      : [quarantine(event, "delivery-actor-unverified")];
  }
  if (kind === "artifact.tracked" || kind === "artifact.closed") {
    const owner = actorOwner(context, event, text(payload, "owner"));
    return owner === null
      ? [quarantine(event, "artifact-owner-unverified")]
      : [roleRecord(context, event, owner, `artifacts/${sequence}`)];
  }
  if (kind === "registry.harness-selected") {
    return isRecordedOperator(event.actor)
      ? [coordinatorRecord(event, "registry")]
      : [quarantine(event, "registry-operator-unverified")];
  }
  if (kind === UPGRADE_KIND) {
    return reservedActor(event) && event.actor.role === WATCHDOG
      ? [coordinatorRecord(event, "upgrades")]
      : [quarantine(event, "maintenance-actor-unverified")];
  }
  if (kind === "store.retired") {
    return isRecordedOperator(event.actor)
      ? [coordinatorRecord(event, "cutover")]
      : [quarantine(event, "maintenance-actor-unverified")];
  }
  if (id === null || pathId === null) {
    return [quarantine(event, "record-id-unverified")];
  }
  if (PROJECT_TASK_KINDS.has(kind)) {
    const owner = text(payload, "owner");
    const reporter = event.actor.role;
    const verifiedOwner = configured(context, owner) ? owner : registered(context, owner);
    const attributed =
      event.actor.worker === undefined &&
      (event.actor.nativeId === null
        ? configured(context, reporter) || (reporter === OPERATOR && reservedActor(event))
        : configured(context, reporter) || registered(context, reporter) !== null);
    return verifiedOwner === null || !attributed
      ? [quarantine(event, "project-task-owner-or-actor-unverified")]
      : [roleRecord(context, event, verifiedOwner, `project-tasks/${pathId}/${sequence}`)];
  }
  switch (kind) {
    case "msg.sent":
    case "msg.imported":
      return originalMessage(context, owners, event, id, pathId);
    case "msg.closed":
    case "msg.decision":
    case "msg.retained": {
      const expected = lookup(owners.messages, id, () => context?.messageOwner?.(id));
      const recipient = actorOwner(context, event, expected?.recipient ?? null);
      return recipient === null
        ? [quarantine(event, "message-original-or-recipient-unverified")]
        : [disposition(context, event, recipient, pathId, payload)];
    }
    case "hold.set":
    case "hold.imported":
    case "hold.released": {
      const owner = regularHoldOwner(context, owners, event, id);
      const handoff = text(payload, "handoff");
      const pathHandoff = recordId(handoff);
      if (
        kind === "hold.released" &&
        isRecordedOperator(event.actor) &&
        owner !== null &&
        handoff !== null &&
        pathHandoff !== null &&
        handoffHoldId(handoff, owner) === id
      ) {
        return [coordinatorRecord(event, `handoffs/${pathHandoff}/hold-releases`)];
      }
      return owner === null ||
        (kind === "hold.released" && actorOwner(context, event, owner) === null)
        ? [quarantine(event, "hold-owner-unverified")]
        : [roleRecord(context, event, owner, `holds/${pathId}/${sequence}`)];
    }
    case "hold.policy-set":
      regularHoldOwner(context, owners, event, id);
      return hasRecordedPolicyIssuer(event)
        ? [coordinatorRecord(event, `holds/${pathId}`)]
        : [quarantine(event, "policy-issuer-unverified")];
    case "hold.policy-released":
      return hasRecordedPolicyIssuer(event)
        ? [coordinatorRecord(event, `holds/${pathId}`)]
        : [quarantine(event, "policy-issuer-unverified")];
    case "compaction.policy-set":
    case "compaction.policy-revoked":
      return hasRecordedPolicyIssuer(event)
        ? [coordinatorRecord(event, `compaction-policies/${pathId}`)]
        : [quarantine(event, "policy-issuer-unverified")];
    case "reminder.claimed":
    case "reminder.settled":
      return event.actor.role !== DELIVERY_KIT &&
        event.actor.worker === undefined &&
        registered(context, event.actor.role) !== null
        ? [coordinatorRecord(event, `reminders/${pathId}`)]
        : [quarantine(event, "coordinator-actor-unverified")];
    case "handoff.opened":
    case "handoff.state":
      return isRecordedOperator(event.actor)
        ? [coordinatorRecord(event, `handoffs/${pathId}`)]
        : [quarantine(event, "handoff-operator-unverified")];
    case "handoff.ready":
    case "handoff.active":
      // `handoff ready ADDRESS` lets any recorded session or the operator recover a role.
      return actorOwner(context, event, text(payload, "role")) !== null ||
        (kind === "handoff.ready" &&
          isRecordedOperator(event.actor) &&
          registered(context, text(payload, "role")) !== null)
        ? [coordinatorRecord(event, `handoffs/${pathId}`)]
        : [quarantine(event, "handoff-participant-unverified")];
    case "request.imported":
    case "request.closed": {
      const owner =
        kind === "request.imported"
          ? registered(context, text(payload, "owner"))
          : actorOwner(
              context,
              event,
              lookup(owners.requests, id, () => context?.requestOwner?.(id)),
            );
      if (kind === "request.imported") {
        owners.requests.set(id, owner);
      }
      return owner === null
        ? [quarantine(event, "request-owner-unverified")]
        : [roleRecord(context, event, owner, `requests/${pathId}/${sequence}`)];
    }
    default:
      if (WORK_EVENTS.has(kind)) {
        return [workRecord(context, owners, event, id, pathId)];
      }
      if (QUESTION_EVENTS.has(kind)) {
        return questionRecords(context, owners, event, id, pathId);
      }
      return [quarantine(event, "event-kind-unrecognised")];
  }
}

/** Project a verified, ordered journal or a batch with prior ownership supplied by the caller. */
export function fileRecords(
  events: readonly StoredEvent[],
  context?: FileRecordContext,
): readonly FileRecord[] {
  const owners: Owners = {
    holds: new Map(),
    messages: new Map(),
    questions: new Map(),
    requests: new Map(),
    work: new Map(),
  };
  const paths = new Set<string>();
  const records: FileRecord[] = [];
  let previous = 0;
  for (const event of events) {
    if (!Number.isSafeInteger(event.seq) || event.seq <= previous) {
      throw new StoreError("filesystem-event-order");
    }
    previous = event.seq;
    for (const record of eventRecords(context, owners, event)) {
      if (paths.has(record.path)) {
        throw new StoreError("filesystem-record-conflict");
      }
      paths.add(record.path);
      records.push(record);
    }
  }
  return records;
}
