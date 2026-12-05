import { isRecord } from "../../../core/encoding/pyjson.ts";
import type { Json, StoredEvent } from "../../types.ts";
import {
  type CheckpointHead,
  messageReductionRefusal,
  verifyCheckpointInput,
} from "./checkpoint.ts";
import { type ClosedHistoryOriginalApproval, importedWorkerTarget } from "./closedHistoryCohort.ts";
import {
  authenticatedRequestClosures,
  historicalRequestReference,
  messageReferenceTokens,
  prospectiveRequestReferences,
  type RequestReferenceField,
} from "./closedHistoryRequestReferences.ts";
import type { FileCheckpointSource } from "./generation.ts";
import { type CompactionScope, MESSAGE_LINK_KINDS, planFileCompaction } from "./plan.ts";

type ScopeState = "open" | "closed" | "unknown";
interface Original {
  readonly event: StoredEvent;
  readonly expired: boolean;
  readonly id: string | null;
  readonly importClose: boolean;
  readonly links: readonly unknown[];
  readonly member: boolean;
  readonly legacyWorkerTarget: string | undefined;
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

function operationalStates(events: readonly StoredEvent[]) {
  const works = new Map<string, Map<string, ScopeState>>();
  const questions = new Map<string, { owner: string; state: ScopeState }>();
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
    if (kind === "question.opened") {
      const owner = text(payload.role);
      if (owner !== null) {
        questions.set(id, {
          owner,
          state:
            !questions.has(id) && actor.role === owner && actor.nativeId !== null
              ? "open"
              : "unknown",
        });
      }
    } else if (kind === "question.answered" || kind === "question.cancelled") {
      const opening = questions.get(id);
      if (opening !== undefined) {
        questions.set(id, {
          ...opening,
          state:
            opening.state === "open" &&
            actor.role === opening.owner &&
            actor.nativeId !== null &&
            (kind !== "question.answered" || payload.role === opening.owner)
              ? "closed"
              : "unknown",
        });
      }
    }
  }
  return {
    question: (id: string): ScopeState => questions.get(id)?.state ?? "unknown",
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

/** Match complete tokens and common message-reference spellings, including in evidence text. */
function retainCanonicalReferences(
  events: readonly StoredEvent[],
  originals: Map<string, Original>,
  legacyCompleteTokenMessageIds: ReadonlySet<string> | undefined,
  { exceptedOriginals, fieldsBySequence }: ReturnType<typeof requestReferenceExceptions>,
): void {
  for (const { kind, payload, seq } of events) {
    const operational = OPERATIONAL_EVENT.test(kind) || kind === "msg.decision";
    // Delivery records can name the legacy message reused as the canonical COMPLETE.
    const legacyDeliveryReference =
      (legacyCompleteTokenMessageIds !== undefined || exceptedOriginals.size > 0) &&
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
        !exceptedOriginals.has(id)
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
    const fields: { value: Json; path?: readonly string[] }[] = [
      requestFields === undefined ? { value: payload } : { path: [], value: payload },
    ];
    while (fields.length > 0) {
      const { path, value } = fields.pop()!;
      if (typeof value === "string") {
        const requestField = referenceField(path);
        const excepted = requestField === undefined ? undefined : requestFields?.get(requestField);
        for (const id of messageReferenceTokens(value)) {
          if (excepted?.has(id) !== true) {
            retain(id);
          }
        }
      } else if (Array.isArray(value)) {
        for (const child of value) {
          fields.push({ value: child });
        }
      } else if (value !== null && typeof value === "object") {
        for (const [key, child] of Object.entries(value)) {
          fields.push(
            { value: key },
            path === undefined ? { value: child } : { path: [...path, key], value: child },
          );
        }
      }
    }
  }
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
      (MESSAGE_LINK_KINDS.has(kind) && originals.has(ref)) ||
      INERT_LINK_KINDS.has(kind) ||
      (kind === "worker-target" && ref === original.legacyWorkerTarget)
    ) {
      continue;
    }
    // A handoff has no closed state here, so it stays an unknown reference.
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

function retainLinkedMessages(originals: ReadonlyMap<string, Original>, all: readonly Original[]) {
  const pending = all.filter(({ retentionRoot }) => retentionRoot);
  const visited = new Set(pending);
  while (pending.length > 0) {
    const { links } = pending.pop()!;
    for (const link of links) {
      if (isRecord(link) && MESSAGE_LINK_KINDS.has(link.kind) && typeof link.ref === "string") {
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

/** Qualify closed message bodies from an independently restored source, without writing it. */
export function qualifyClosedHistory(
  source: FileCheckpointSource,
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
    legacyCompleteTokenMessageIds,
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
    },
    reduced,
    (event, planned, close, reasonBeforeReduction, verifiedGenerated) => {
      const id = text(event.payload.id);
      const policy = typeof approved === "function" ? approved(event, close) : undefined;
      const auditedTarget =
        id !== null && approved !== undefined && typeof approved !== "function"
          ? approved.get(id)?.legacyWorkerTarget
          : undefined;
      const original = {
        event,
        expired: planned === "already-compacted",
        id,
        importClose: close === event,
        legacyWorkerTarget:
          auditedTarget !== undefined &&
          close === event &&
          auditedTarget === importedWorkerTarget(event)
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
  const states = operationalStates(events);
  const exceptions = requestReferenceExceptions(events, originals, states, approved);
  retainCanonicalReferences(events, originals, legacyCompleteTokenMessageIds, exceptions);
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
    original.retentionRoot ||= original.reason !== null;
    if (!original.member && original.reason === null) {
      original.reason = "outside-approved-cohort";
      original.retentionRoot = messageWindow !== 0;
    }
  }
  retainLinkedMessages(originals, all);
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
