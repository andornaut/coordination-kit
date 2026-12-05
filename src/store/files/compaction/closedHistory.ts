import { isRecord } from "../../../core/encoding/pyjson.ts";
import { isCanonicalUuid } from "../../../core/ids.ts";
import { handoffHoldId } from "../../projections/handoffs.ts";
import { HANDOFF_TRANSITIONS, type HandoffState } from "../../sessions/handoffs.ts";
import { type Json, ROLE, type StoredEvent } from "../../types.ts";
import {
  type CheckpointHead,
  messageReductionRefusal,
  verifyCheckpointInput,
} from "./checkpoint.ts";
import {
  archiveWorkerTarget,
  type ClosedHistoryOriginalApproval,
  importedWorkerTarget,
} from "./closedHistoryCohort.ts";
import { questionHistory } from "./closedHistoryQuestions.ts";
import {
  authenticatedRequestClosures,
  historicalRequestReference,
  messageReferenceTokens,
  prospectiveRequestReferences,
  type RequestReferenceField,
} from "./closedHistoryRequestReferences.ts";
import type { FileCheckpointSource } from "./generationSource.ts";
import { type CompactionScope, historyMessageLink, planFileCompaction } from "./plan.ts";

type ScopeState = "open" | "closed" | "unknown";
interface Original {
  readonly event: StoredEvent;
  readonly expired: boolean;
  readonly id: string | null;
  readonly importClose: boolean;
  readonly links: readonly unknown[];
  readonly member: boolean;
  readonly legacyWorkerTarget: string | undefined;
  readonly legacyArchive: boolean;
  readonly verifiedGenerated: boolean;
  readonly withinPolicyAge: boolean;
  reason: string | null;
  retentionRoot: boolean;
}

/**
 * The approved cohort: exact audited IDs and optional legacy exceptions, or a rule over each
 * original and its planner close. Only members are selected or listed. Age protects separately
 * from scope because exclusion from a cohort alone cannot retain an already-reduced body.
 */
export type ClosedHistoryCohortRule =
  | ReadonlyMap<string, ClosedHistoryOriginalApproval>
  | ((
      original: StoredEvent,
      close: StoredEvent | undefined,
    ) => { readonly member: boolean; readonly withinAge: boolean });

export interface ClosedHistoryQualification {
  readonly head: CheckpointHead;
  readonly registryRevision: number;
  readonly window: number;
  readonly selected: readonly string[];
  readonly excluded: readonly {
    readonly id: string | null;
    readonly seq: number;
    readonly reason: string;
  }[];
}

const OPERATIONAL_EVENT =
  /^(?:work|question|hold|decision|handoff|request|recovery|restore|migration|project|project-task|task|store)\./;
const MESSAGE_PREFIX = /^(?:(?:message|messages|msg):)+/i;
/** Reduction keeps links, so a link to an immutable or external object keeps its only copy. */
const INERT_LINK_KINDS: ReadonlySet<unknown> = new Set([
  "artifact",
  "commit",
  "event",
  "event-kind",
  "evidence",
  "policy",
  "release",
  "review",
  "unblock-recipient",
]);

function text(value: Json | undefined): string | null {
  return typeof value === "string" ? value : null;
}

interface HandoffLifecycle {
  readonly operator: string;
  readonly roles: ReadonlySet<string>;
  readonly ready: Set<string>;
  readonly active: Set<string>;
  state: HandoffState;
}

function openHandoffRecord(
  event: StoredEvent,
  id: string,
  operator: string,
): HandoffLifecycle | null {
  const { from, roles, to } = event.payload;
  if (
    event.key !== `handoff.opened:${id}` ||
    !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) ||
    (to !== "claude" && to !== "codex") ||
    !Array.isArray(roles) ||
    roles.length === 0
  ) {
    return null;
  }
  const source = to === "claude" ? "codex" : "claude";
  const scope = new Set<string>();
  for (const role of roles) {
    if (
      !isRecord(role) ||
      role.from !== source ||
      typeof role.role !== "string" ||
      !ROLE.test(role.role) ||
      scope.has(role.role)
    ) {
      return null;
    }
    scope.add(role.role);
  }
  return from === source
    ? { active: new Set(), operator, ready: new Set(), roles: scope, state: "preparing" }
    : null;
}

function advanceHandoff(
  event: StoredEvent,
  id: string,
  role: string,
  record: HandoffLifecycle,
): boolean {
  const { key, kind, payload } = event;
  if (kind === "handoff.state") {
    const { from, state } = payload;
    if (
      (state !== "prepared" &&
        state !== "sent" &&
        state !== "completed" &&
        state !== "cancelled") ||
      role !== record.operator ||
      key !== `handoff.state:${id}:${state}` ||
      from !== record.state ||
      !HANDOFF_TRANSITIONS[state]?.includes(record.state) ||
      (state === "prepared" && record.ready.size !== record.roles.size) ||
      (state === "completed" && record.active.size !== record.roles.size)
    ) {
      return false;
    }
    record.state = state;
    return true;
  }
  const ready = kind === "handoff.ready";
  if (
    (!ready && kind !== "handoff.active") ||
    key !== `${kind}:${id}:${role}` ||
    role !== payload.role ||
    !record.roles.has(role) ||
    record.state !== (ready ? "preparing" : "sent") ||
    (ready && payload.hold !== handoffHoldId(id, role))
  ) {
    return false;
  }
  const marks = ready ? record.ready : record.active;
  if (marks.has(role)) {
    return false;
  }
  marks.add(role);
  return true;
}

/** Check only structured handoff links against their independently verified journal history. */
function terminalHandoffs(events: readonly StoredEvent[]): ReadonlySet<string> {
  const records = new Map<string, HandoffLifecycle | null>();
  for (const event of events) {
    const { actor, kind, payload } = event;
    const id = text(payload.id);
    if (!kind.startsWith("handoff.") || id === null) {
      continue;
    }
    const { nativeId, role, worker } = actor;
    if (role === null || !ROLE.test(role) || !isCanonicalUuid(nativeId) || worker !== undefined) {
      records.set(id, null);
      continue;
    }
    if (kind === "handoff.opened" && !records.has(id)) {
      records.set(id, openHandoffRecord(event, id, role));
      continue;
    }
    const record = records.get(id);
    if (record == null || !advanceHandoff(event, id, role, record)) {
      records.set(id, null);
    }
  }
  return new Set(
    [...records]
      .filter(([, record]) => record?.state === "completed" || record?.state === "cancelled")
      .map(([id]) => id),
  );
}

function operationalStates(events: readonly StoredEvent[], proveHandoffs: boolean) {
  const works = new Map<string, Map<string, ScopeState>>();
  for (const { actor, kind, payload } of events) {
    const id = text(payload.id);
    if (id === null) {
      continue;
    }
    const repository = text(payload.repository);
    if (kind.startsWith("work.") && repository !== null) {
      const entries = works.get(id) ?? new Map<string, ScopeState>();
      works.set(id, entries);
      const before = entries.get(repository);
      if (kind === "work.finished") {
        const exact =
          actor.role !== null &&
          actor.role === payload.owner &&
          actor.nativeId !== null &&
          (payload.status === undefined ||
            payload.status === "done" ||
            payload.status === "cancelled" ||
            payload.status === "superseded");
        entries.set(repository, before === "unknown" || !exact ? "unknown" : "closed");
      } else if (before === undefined) {
        entries.set(repository, "open");
      } else if (before === "closed" && kind === "work.started") {
        entries.set(repository, "unknown");
      }
    }
  }
  return {
    question: questionHistory(events),
    terminalHandoffs: proveHandoffs ? terminalHandoffs(events) : new Set<string>(),
    work: (ref: string): ScopeState => {
      const [value, id, ...rest] = ref.split(":");
      if (value === undefined || rest.length > 0) {
        return "unknown";
      }
      if (id !== undefined) {
        return works.get(id)?.get(value) ?? "unknown";
      }
      const matches = works.get(value);
      return matches?.size === 1 ? matches.values().next().value! : "unknown";
    },
  };
}

function requestReferenceExceptions(
  events: readonly StoredEvent[],
  originals: ReadonlyMap<string, Original>,
  states: ReturnType<typeof operationalStates>,
  approved: ClosedHistoryCohortRule | undefined,
  archival: ReadonlySet<string> | undefined,
) {
  const closures = authenticatedRequestClosures(events);
  const fieldsBySequence = new Map<number, Map<RequestReferenceField, Set<string>>>();
  const exceptedOriginals = new Set<string>();
  const allow = (seq: number, field: RequestReferenceField, id: string) => {
    const fields = fieldsBySequence.get(seq) ?? new Map<RequestReferenceField, Set<string>>();
    const ids = fields.get(field) ?? new Set<string>();
    ids.add(id);
    fields.set(field, ids);
    fieldsBySequence.set(seq, fields);
    exceptedOriginals.add(id);
  };
  if (approved !== undefined && typeof approved !== "function") {
    const head = events.at(-1)?.seq ?? 0;
    for (const [id, { closedRequestReferences }] of approved) {
      if (closedRequestReferences === undefined || originals.get(id)?.importClose !== true) {
        continue;
      }
      for (const reference of closedRequestReferences) {
        const field = historicalRequestReference(closures, id, reference, head);
        if (field !== undefined) {
          allow(reference.seq, field, id);
        }
      }
    }
  }
  if (archival !== undefined) {
    const head = events.at(-1)?.seq ?? 0;
    for (const [request, { closed, imported }] of closures) {
      const source = imported.payload.source;
      const refs = [
        { seq: imported.seq, text: isRecord(source) ? source.reference : undefined },
        { seq: closed.seq, text: closed.payload.reason },
      ];
      for (const { seq, text: ref } of refs) {
        if (typeof ref !== "string") {
          continue;
        }
        for (const id of messageReferenceTokens(ref)) {
          if (archival.has(id)) {
            const field = historicalRequestReference(closures, id, { request, seq }, head);
            if (field !== undefined) {
              allow(seq, field, id);
            }
          }
        }
      }
    }
  }
  for (const { closeSeq, id, importSeq } of prospectiveRequestReferences(
    closures,
    events,
    (question) => states.question(question) === "closed",
  )) {
    allow(importSeq, "source.reference", id);
    allow(closeSeq, "sourceMessage.id", id);
  }
  return { exceptedOriginals, fieldsBySequence };
}

function referenceField(path: readonly string[] | undefined): RequestReferenceField | undefined {
  if (path?.length === 1 && path[0] === "reason") {
    return "reason";
  }
  if (path?.length === 2 && path[0] === "source" && path[1] === "reference") {
    return "source.reference";
  }
  if (path?.length === 2 && path[0] === "sourceMessage" && path[1] === "id") {
    return "sourceMessage.id";
  }
  return undefined;
}

function historicalArchiveExceptions(
  approved: ClosedHistoryCohortRule | undefined,
  requestClosed: ReadonlySet<string>,
  workChain: ReadonlySet<string>,
) {
  const declineIds = new Map<number, string>();
  const reviewPositions = new Map<number, Map<number, string>>();
  const workFields = new Map<
    number,
    { id: string; field: "work.blocked.reason" | "work.evidence.ref" }
  >();
  if (approved !== undefined && typeof approved !== "function") {
    for (const [
      id,
      { archiveDecline, archiveReviewOpen, archiveWorkCitation, legacyArchive },
    ] of approved) {
      if (legacyArchive !== true || (!requestClosed.has(id) && !workChain.has(id))) {
        continue;
      }
      if (archiveDecline !== undefined && requestClosed.has(id)) {
        declineIds.set(archiveDecline.promptSeq, id);
        declineIds.set(archiveDecline.replySeq, id);
      }
      if (archiveWorkCitation !== undefined && workChain.has(id)) {
        workFields.set(archiveWorkCitation.seq, { field: archiveWorkCitation.field, id });
      }
      for (const { index, seq } of archiveReviewOpen ?? []) {
        const fields = reviewPositions.get(seq) ?? new Map<number, string>();
        fields.set(index, id);
        reviewPositions.set(seq, fields);
      }
    }
  }
  return { declineIds, reviewPositions, workFields };
}

/** Match complete tokens and common message-reference spellings, including in evidence text. */
function retainCanonicalReferences(
  events: readonly StoredEvent[],
  originals: Map<string, Original>,
  legacyCompleteTokenMessageIds: ReadonlySet<string> | undefined,
  { exceptedOriginals, fieldsBySequence }: ReturnType<typeof requestReferenceExceptions>,
  approved: ClosedHistoryCohortRule | undefined,
  workChain: ReadonlySet<string>,
): void {
  const { declineIds, reviewPositions, workFields } = historicalArchiveExceptions(
    approved,
    exceptedOriginals,
    workChain,
  );
  for (const { kind, payload, seq } of events) {
    const operational = OPERATIONAL_EVENT.test(kind) || kind === "msg.decision";
    // Delivery records can name the legacy message reused as the canonical COMPLETE.
    const legacyDeliveryReference =
      (legacyCompleteTokenMessageIds !== undefined ||
        exceptedOriginals.size > 0 ||
        workChain.size > 0) &&
      /^(?:bus|review)\./.test(kind);
    const completeId = kind === "bus.complete" ? text(payload.messageId) : null;
    const complete = completeId === null ? undefined : originals.get(completeId);
    const expiredComplete =
      complete?.expired === true && !complete.verifiedGenerated ? completeId : null;
    if (!operational && !legacyDeliveryReference && expiredComplete === null) {
      continue;
    }
    const retain = (id: string) => {
      if (
        !operational &&
        id !== expiredComplete &&
        legacyCompleteTokenMessageIds?.has(id) !== true &&
        !exceptedOriginals.has(id) &&
        !workChain.has(id)
      ) {
        return;
      }
      const original = originals.get(id);
      if (original !== undefined) {
        original.reason ??= "canonical-message-reference";
        original.retentionRoot = true;
      }
    };
    const requestFields = fieldsBySequence.get(seq);
    const declineId = kind === "msg.decision" ? declineIds.get(seq) : undefined;
    const openExceptions = kind === "review.brief" ? reviewPositions.get(seq) : undefined;
    const workField = workFields.get(seq);
    const fields: { value: Json; path?: readonly string[] }[] = [
      requestFields === undefined &&
      openExceptions === undefined &&
      declineId === undefined &&
      workField === undefined
        ? { value: payload }
        : { path: [], value: payload },
    ];
    while (fields.length > 0) {
      const { path, value } = fields.pop()!;
      if (typeof value === "string") {
        const requestField = referenceField(path);
        const excepted = requestField === undefined ? undefined : requestFields?.get(requestField);
        for (const id of messageReferenceTokens(value)) {
          const exactWorkField =
            workField?.id === id && path?.length === 1 && `${kind}.${path[0]}` === workField.field;
          if (excepted?.has(id) !== true && !exactWorkField) {
            retain(id);
          }
        }
      } else if (Array.isArray(value)) {
        for (const child of value) {
          fields.push({ value: child });
        }
      } else if (value !== null && typeof value === "object") {
        for (const [key, child] of Object.entries(value)) {
          if (
            path?.length === 0 &&
            key === "id" &&
            declineId !== undefined &&
            child === declineId
          ) {
            continue;
          }
          if (
            path?.length === 0 &&
            key === "open" &&
            openExceptions !== undefined &&
            Array.isArray(child)
          ) {
            for (const [index, item] of child.entries()) {
              if (typeof item !== "string" || openExceptions.get(index) !== item) {
                fields.push({ value: item });
              }
            }
            continue;
          }
          fields.push(
            { value: key },
            path === undefined ? { value: child } : { path: [...path, key], value: child },
          );
        }
      }
    }
  }
}

/** Only explicitly approved originals reachable within a verified work-citation cohort. */
function verifiedWorkChain(
  approved: ClosedHistoryCohortRule | undefined,
  originals: ReadonlyMap<string, Original>,
): ReadonlySet<string> {
  const ids = new Set<string>();
  if (approved === undefined || typeof approved === "function") {
    return ids;
  }
  const pending = [...approved].flatMap(([id, entry]) =>
    entry.archiveWorkCitation === undefined ? [] : [id],
  );
  for (const id of pending) {
    const original = originals.get(id);
    if (ids.has(id) || original === undefined || approved.get(id)?.archiveWorkChain !== true) {
      continue;
    }
    ids.add(id);
    for (const link of original.links) {
      if (
        isRecord(link) &&
        typeof link.ref === "string" &&
        historyMessageLink(link.kind, link.ref, false)
      ) {
        pending.push(link.ref);
      }
    }
  }
  return ids;
}

/** Check every link and report an open work or question reference before an unknown one. */
function linkRefusal(
  original: Original,
  originals: ReadonlyMap<string, Original>,
  states: ReturnType<typeof operationalStates>,
): string | null {
  let refusal: string | null = null;
  for (const link of original.links) {
    if (!isRecord(link) || typeof link.ref !== "string") {
      refusal = "unknown-operational-reference";
      continue;
    }
    const { kind, ref } = link;
    if (
      (historyMessageLink(kind, ref, original.legacyArchive) && originals.has(ref)) ||
      INERT_LINK_KINDS.has(kind) ||
      (kind === "worker-target" && ref === original.legacyWorkerTarget)
    ) {
      continue;
    }
    if (kind === "handoff" && states.terminalHandoffs.has(ref)) {
      continue;
    }
    const state = kind === "work" || kind === "question" ? states[kind](ref) : "unknown";
    if (state === "open") {
      return `open-${kind as string}-reference`;
    }
    if (state === "unknown") {
      refusal = "unknown-operational-reference";
    }
  }
  return refusal;
}

function messageLinks(
  ids: ReadonlySet<string>,
  event: StoredEvent,
  close?: StoredEvent,
): readonly unknown[] {
  const links: unknown[] = Array.isArray(event.payload.links) ? [...event.payload.links] : [];
  const payloads =
    close === undefined || close === event ? [event.payload] : [event.payload, close.payload];
  for (const payload of payloads) {
    if (payload.work != null) {
      links.push({ kind: "work", ref: payload.work });
    }
    if (payload.supersededBy != null) {
      links.push({ kind: "message", ref: payload.supersededBy });
    }
    if (Array.isArray(payload.evidence)) {
      for (const ref of payload.evidence) {
        if (typeof ref === "string" && (ids.has(ref) || MESSAGE_PREFIX.test(ref))) {
          links.push({
            kind: "message",
            ref: ids.has(ref) ? ref : ref.replace(MESSAGE_PREFIX, ""),
          });
        }
      }
    }
  }
  return links;
}

function retainLinkedMessages(
  originals: ReadonlyMap<string, Original>,
  all: readonly Original[],
  archival: boolean,
) {
  const pending = all.filter(({ retentionRoot }) => retentionRoot);
  const visited = new Set(pending);
  while (pending.length > 0) {
    const { links } = pending.pop()!;
    for (const link of links) {
      if (
        isRecord(link) &&
        typeof link.ref === "string" &&
        historyMessageLink(link.kind, link.ref, archival)
      ) {
        const target = originals.get(link.ref);
        if (target !== undefined && !visited.has(target)) {
          visited.add(target);
          target.reason ??= "protected-message-reference";
          pending.push(target);
        }
      }
    }
  }
}

/** Qualify closed message bodies from a verified checkpoint and tail without writing. */
export function qualifyClosedHistory(
  source: Pick<FileCheckpointSource, "previous" | "tail">,
  scope: CompactionScope,
  anchor: CheckpointHead,
  approved?: ClosedHistoryCohortRule,
): ClosedHistoryQualification {
  const { events, first, head, reduced } = verifyCheckpointInput(
    source.tail.events,
    anchor,
    source.previous,
  );
  const originals = new Map<string, Original>();
  const ids = new Set(
    events.flatMap(({ kind, payload }) =>
      (kind === "msg.sent" || kind === "msg.imported") && typeof payload.id === "string"
        ? [payload.id]
        : [],
    ),
  );
  const all: Original[] = [];
  const {
    legacyArchiveMessageIds,
    legacyCompleteTokenMessageIds,
    legacyHandledDuplicates,
    messageWindow,
    registeredGames,
    registeredRoles,
    registryRevision,
  } = scope;
  const { window } = planFileCompaction(
    events,
    {
      registeredGames,
      registeredRoles,
      registryRevision,
      ...(messageWindow === undefined ? {} : { messageWindow }),
      ...(legacyCompleteTokenMessageIds === undefined ? {} : { legacyCompleteTokenMessageIds }),
      ...(legacyArchiveMessageIds === undefined ? {} : { legacyArchiveMessageIds }),
      ...(legacyHandledDuplicates === undefined ? {} : { legacyHandledDuplicates }),
    },
    reduced,
    (event, planned, close, reasonBeforeReduction, verifiedGenerated) => {
      const id = text(event.payload.id);
      const policy = typeof approved === "function" ? approved(event, close) : undefined;
      const auditedTarget =
        id !== null && approved !== undefined && typeof approved !== "function"
          ? approved.get(id)?.legacyWorkerTarget
          : undefined;
      const legacyArchive = id !== null && legacyArchiveMessageIds?.has(id) === true;
      const original = {
        event,
        expired: planned === "already-compacted",
        id,
        importClose: close === event,
        legacyArchive,
        legacyWorkerTarget:
          auditedTarget !== undefined &&
          (legacyArchive
            ? auditedTarget === archiveWorkerTarget(event)
            : close === event && auditedTarget === importedWorkerTarget(event))
            ? auditedTarget
            : undefined,
        links: messageLinks(ids, event, close),
        member:
          policy?.member ??
          (approved === undefined ||
            (typeof approved !== "function" && id !== null && approved.has(id))),
        reason:
          planned === "replacement-unverified"
            ? null
            : (planned ?? "replacement-selection-not-allowed"),
        retentionRoot:
          reasonBeforeReduction !== null && reasonBeforeReduction !== "replacement-unverified",
        verifiedGenerated,
        withinPolicyAge: policy?.withinAge === true,
      };
      all.push(original);
      if (id !== null) {
        originals.set(id, original);
      }
    },
  );
  const states = operationalStates(events, messageWindow === 0);
  const exceptions = requestReferenceExceptions(
    events,
    originals,
    states,
    approved,
    legacyArchiveMessageIds,
  );
  const workChain = verifiedWorkChain(approved, originals);
  retainCanonicalReferences(
    events,
    originals,
    legacyCompleteTokenMessageIds,
    exceptions,
    approved,
    workChain,
  );
  for (const original of all) {
    if (original.expired) {
      // A verified reduction lacks its original body. Judge the independent protection from
      // preserved metadata and links without trying to reduce it or applying cohort omission.
      original.retentionRoot ||=
        original.withinPolicyAge || linkRefusal(original, originals, states) !== null;
      continue;
    }
    if (original.reason === null && (original.member || messageWindow === 0)) {
      original.reason =
        messageReductionRefusal(original.event, anchor.seq || first.seq) ??
        linkRefusal(original, originals, states);
    }
    if (
      original.id !== null &&
      typeof approved !== "function" &&
      approved?.get(original.id)?.archiveWorkChain === true &&
      !workChain.has(original.id)
    ) {
      original.reason ??= "work-citation-chain-unverified";
    }
    original.retentionRoot ||= original.reason !== null;
    if (!original.member && original.reason === null) {
      original.reason = "outside-approved-cohort";
      original.retentionRoot = messageWindow !== 0;
    }
  }
  retainLinkedMessages(originals, all, legacyArchiveMessageIds !== undefined);
  all.sort((a, b) => a.event.seq - b.event.seq);
  const selected: string[] = [];
  const excluded: { id: string | null; seq: number; reason: string }[] = [];
  for (const { event, id, member, reason } of all) {
    if (!member) {
      continue;
    }
    if (reason === null && id !== null) {
      selected.push(id);
    } else {
      excluded.push({ id, reason: reason ?? "ownership-unverified", seq: event.seq });
    }
  }
  return {
    excluded,
    head,
    registryRevision,
    selected,
    window: Math.max(window, messageWindow ?? window),
  };
}
