import { isRecord } from "../../../core/encoding/pyjson.ts";
import { ROLE, type StoredEvent } from "../../types.ts";
import {
  requestSourceMessageId,
  verifiedRequestSourceMessage,
} from "../../work-records/requests.ts";

export interface ClosedRequestReference {
  readonly request: string;
  readonly seq: number;
}

export type RequestReferenceField = "source.reference" | "reason" | "sourceMessage.id";

interface RequestClosure {
  readonly imported: StoredEvent;
  readonly closed: StoredEvent;
}

/** The same tokens used for canonical references, including evidence and namespaced IDs. */
export function* messageReferenceTokens(field: string): Iterable<string> {
  yield field;
  for (const token of field.matchAll(/[A-Za-z0-9][A-Za-z0-9._:-]*/g)) {
    const ref = token[0].replace(/[.:]+$/, "");
    for (let start = 0; start < ref.length;) {
      const part = ref.slice(start);
      yield part;
      if (part.endsWith(".json")) {
        yield part.slice(0, -5);
      }
      const separator = ref.indexOf(":", start);
      if (separator === -1) {
        break;
      }
      start = separator + 1;
    }
  }
}

function sourceReference({ payload }: StoredEvent): unknown {
  return isRecord(payload.source) ? payload.source.reference : undefined;
}

function bound(event: StoredEvent): boolean {
  const { nativeId, role, worker } = event.actor;
  return (
    role !== null && ROLE.test(role) && nativeId !== null && nativeId !== "" && worker === undefined
  );
}

/** One unambiguous import followed by a closure from that request's bound owner. */
export function authenticatedRequestClosures(
  events: readonly StoredEvent[],
): ReadonlyMap<string, RequestClosure> {
  const imported = new Map<string, StoredEvent>();
  const closed = new Map<string, RequestClosure>();
  const invalid = new Set<string>();
  for (const event of events) {
    const { actor, key, kind, payload } = event;
    if (!kind.startsWith("request.") || typeof payload.id !== "string") {
      continue;
    }
    const id = payload.id;
    const original = imported.get(id);
    if (
      kind === "request.imported" &&
      original === undefined &&
      key === `request.imported:${id}` &&
      typeof payload.owner === "string" &&
      ROLE.test(payload.owner) &&
      bound(event)
    ) {
      imported.set(id, event);
    } else if (
      kind === "request.closed" &&
      original !== undefined &&
      !closed.has(id) &&
      key === `request.closed:${id}` &&
      actor.role === original.payload.owner &&
      typeof payload.reason === "string" &&
      payload.reason.trim() !== "" &&
      bound(event)
    ) {
      closed.set(id, { closed: event, imported: original });
    } else {
      invalid.add(id);
    }
  }
  for (const id of invalid) {
    closed.delete(id);
  }
  return closed;
}

/** Qualify precisely the legacy evidence field named by one audited event for one original. */
export function historicalRequestReference(
  closures: ReadonlyMap<string, RequestClosure>,
  originalId: string,
  { request, seq }: ClosedRequestReference,
  auditSequence: number,
): RequestReferenceField | undefined {
  const closure = closures.get(request);
  if (
    closure === undefined ||
    closure.closed.seq > auditSequence ||
    closure.imported.payload.question !== null
  ) {
    return undefined;
  }
  const reference =
    seq === closure.imported.seq
      ? sourceReference(closure.imported)
      : seq === closure.closed.seq
        ? closure.closed.payload.reason
        : undefined;
  if (
    typeof reference !== "string" ||
    !Array.from(messageReferenceTokens(reference)).includes(originalId)
  ) {
    return undefined;
  }
  return seq === closure.imported.seq ? "source.reference" : "reason";
}

interface ProspectiveRequestReference {
  readonly id: string;
  readonly importSeq: number;
  readonly closeSeq: number;
}

/** Independently check the exact typed source and immutable body from a future owner close. */
export function prospectiveRequestReferences(
  closures: ReadonlyMap<string, RequestClosure>,
  events: readonly StoredEvent[],
  questionClosed: (id: string) => boolean,
): readonly ProspectiveRequestReference[] {
  const selected: ProspectiveRequestReference[] = [];
  for (const { closed, imported } of closures.values()) {
    const proof = closed.payload.sourceMessage;
    const id = requestSourceMessageId(sourceReference(imported));
    const question = imported.payload.question;
    if (
      id === null ||
      !isRecord(proof) ||
      proof.id !== id ||
      typeof proof.originalSeq !== "number" ||
      (question !== null && !(typeof question === "string" && questionClosed(question)))
    ) {
      continue;
    }
    const original = events[proof.originalSeq - 1];
    const owner = imported.payload.owner;
    if (
      original !== undefined &&
      original.seq < imported.seq &&
      (original.payload.to === owner || original.payload.from === owner) &&
      verifiedRequestSourceMessage(original, proof)
    ) {
      selected.push({ closeSeq: closed.seq, id, importSeq: imported.seq });
    }
  }
  return selected;
}
