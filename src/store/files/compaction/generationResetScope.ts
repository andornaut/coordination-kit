// Preserve exact live dependencies when historical message bodies and transport events are retired.
import { isRecord } from "../../../core/encoding/pyjson.ts";
import type { Store } from "../../db.ts";
import { canonicalJson, sha256 } from "../../eventCodec.ts";
import { codexWakeProof } from "../../messages/codexWakeProof.ts";
import { messageDecision } from "../../messages/decisions.ts";
import type { ProjectionIndex, ProjectionRow } from "../../projectionIndex.ts";
import { ensure, type StoredEvent } from "../../types.ts";
import { messageReferenceTokens } from "./closedHistoryRequestReferences.ts";

type Reader = Pick<Store, "events" | "head" | "index">;

export interface RetainedBodyRetirement {
  readonly id: string;
  readonly bodySha256: string;
  readonly retentionSeq: number;
  readonly retentionHash: string;
}

const TERMINAL_MESSAGES = new Set(["handled", "superseded"]);
const TERMINAL_REQUESTS = new Set(["answered", "cancelled", "closed", "declined", "superseded"]);
const TERMINAL_HANDOFFS = new Set(["cancelled", "completed"]);
const TERMINAL_TASKS = new Set(["cancelled", "declined", "landed"]);
const TRANSPORT_KINDS = new Set([
  "notice.consumed",
  "notice.released",
  "wake.claimed",
  "wake.coalesced",
  "wake.completed",
  "wake.guarded",
  "wake.rearmed",
]);
const LEDGER_TABLES = [
  "compaction_policies",
  "decisions",
  "handoff_roles",
  "handoffs",
  "holds",
  "policy_holds",
  "project_task_used_approvals",
  "project_tasks",
  "question_answers",
  "question_codex",
  "question_native_links",
  "questions",
  "requests",
  "sessions",
  "work",
  "work_evidence",
  "work_retained",
] as const;
const DELIVERY_TABLES = [
  "bus_completes",
  "bus_event_keys",
  "bus_events",
  "bus_work",
  "review_briefs",
] as const;

interface Digest {
  readonly count: number;
  readonly sha256: string;
}

interface ResetFootprint {
  readonly keepMessageIds: ReadonlySet<string>;
  readonly keepWakeIds: ReadonlySet<string>;
  readonly liveWakeRoles: ReadonlySet<string>;
}

export interface GenerationResetInventory {
  readonly head: ReturnType<Reader["head"]>;
  readonly messages: {
    readonly keep: Digest;
    readonly retire: Digest;
    readonly retireBodyBytes: number;
    readonly protectedWithoutBody: readonly string[];
  };
  readonly transport: { readonly keep: Digest; readonly retire: Digest };
  readonly active: GenerationResetActiveState;
}

export interface GenerationResetScope extends ResetFootprint {
  readonly retireMessageIds: ReadonlySet<string>;
  readonly retireWakeSequences: ReadonlySet<number>;
  readonly inventory: GenerationResetInventory;
}

export interface GenerationResetActiveState {
  readonly messageMetadata: Digest;
  readonly messages: Digest;
  readonly messageWakes: Digest;
  readonly wakes: Digest;
  readonly wakeState: Digest;
  readonly activeRetentionRoutes: Digest;
  readonly ledger: Readonly<Record<string, Digest>>;
  readonly delivery: Readonly<Record<string, Digest>>;
  readonly eventKeys: Digest;
}

function digest(values: readonly unknown[]): Digest {
  return { count: values.length, sha256: sha256(canonicalJson(values.map(canonicalJson).sort())) };
}

function tableDigests(index: ProjectionIndex, tables: readonly string[]): Record<string, Digest> {
  return Object.fromEntries(tables.map((name) => [name, digest(index.rows(name))]));
}

/** Equivalent views must preserve these records after the selected transport events are retired. */
export function generationResetActiveState(
  store: Reader,
  { keepMessageIds, keepWakeIds, liveWakeRoles }: ResetFootprint,
): GenerationResetActiveState {
  const { index } = store;
  const select = (table: string, field: string, ids: ReadonlySet<string>) =>
    index.rows(table).filter((row) => typeof row[field] === "string" && ids.has(row[field]));
  // Historical routes stay active while their original is open; retention itself ended in CK 20.
  const routes = index.rows("review_retention_routes").filter((row) => {
    const state = index.get("messages", [row.id!])?.state;
    return state === "sent" || state === "delivered";
  });
  return {
    activeRetentionRoutes: digest(routes),
    delivery: tableDigests(index, DELIVERY_TABLES),
    eventKeys: digest(store.events().map(({ key, kind, seq }) => [seq, key, kind])),
    ledger: tableDigests(index, LEDGER_TABLES),
    messageMetadata: digest(
      index
        .rows("messages")
        .map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => key !== "body"))),
    ),
    messageWakes: digest(select("message_wakes", "message_id", keepMessageIds)),
    messages: digest(select("messages", "id", keepMessageIds)),
    wakeState: digest(select("wake_state", "role", liveWakeRoles)),
    wakes: digest(select("wakes", "id", keepWakeIds)),
  };
}

function ids(rows: readonly ProjectionRow[], field = "id"): Set<string> {
  return new Set(rows.map((row) => row[field]).filter((value) => typeof value === "string"));
}

function workKey(row: Record<string, unknown>): string {
  return canonicalJson([row.repository ?? null, row.id ?? null]);
}

/** Visit references in exact JSON fields or evidence text without copying message body contents. */
function visitReferences(value: unknown, add: (ref: string) => void): void {
  if (typeof value === "string") {
    for (const token of messageReferenceTokens(value)) {
      add(token);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      visitReferences(item, add);
    }
  } else if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key !== "body") {
        visitReferences(key, add);
        visitReferences(item, add);
      }
    }
  }
}

function visitCellReferences(value: unknown, add: (ref: string) => void): void {
  if (typeof value === "string" && /^[{[]/.test(value.trimStart())) {
    try {
      visitReferences(JSON.parse(value), add);
      return;
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
    }
  }
  visitReferences(value, add);
}

function liveLedgerReferences(
  index: ProjectionIndex,
  events: readonly StoredEvent[],
  add: (ref: string) => void,
  exact?: RetainedBodyRetirement,
): void {
  const work = index.rows("work").filter((row) => row.state !== "finished");
  const liveWork = new Set(work.map(workKey));
  const liveWorkNames = ids(work);
  const liveQuestions = ids(index.rows("questions").filter((row) => row.state === "pending"));
  const liveHolds = ids(
    [...index.rows("holds"), ...index.rows("policy_holds")].filter((row) => row.state === "active"),
  );
  const liveRequests = ids(
    index
      .rows("requests")
      .filter((row) => row.closed_at == null && !TERMINAL_REQUESTS.has(String(row.state))),
  );
  const liveHandoffs = ids(
    index.rows("handoffs").filter((row) => !TERMINAL_HANDOFFS.has(String(row.state))),
  );
  const liveTasks = ids(
    index.rows("project_tasks").filter((row) => !TERMINAL_TASKS.has(String(row.state))),
  );
  for (const { kind, payload, seq } of events) {
    const id = payload.id;
    if (typeof id !== "string") {
      continue;
    }
    if (
      (kind.startsWith("work.") && liveWork.has(workKey(payload))) ||
      (kind.startsWith("question.") &&
        (liveQuestions.has(id) ||
          (typeof payload.work === "string" && liveWorkNames.has(payload.work)))) ||
      (kind.startsWith("hold.") && liveHolds.has(id)) ||
      (kind.startsWith("request.") && liveRequests.has(id)) ||
      (kind.startsWith("handoff.") && liveHandoffs.has(id)) ||
      (kind.startsWith("project-task.") && liveTasks.has(id))
    ) {
      if (exact !== undefined && seq === exact.retentionSeq) {
        const { reason, ...otherFields } = payload;
        visitReferences(otherFields, add);
        visitReferences(reason, (ref) => {
          if (ref !== exact.id) {
            add(ref);
          }
        });
      } else {
        visitReferences(payload, add);
      }
    }
  }
}

function pendingMessageDecision(
  row: ProjectionRow,
  original: StoredEvent,
  byKey: ReadonlyMap<string, StoredEvent>,
): boolean {
  const { bodySha256, from, id, to } = original.payload;
  return (
    typeof id === "string" &&
    typeof from === "string" &&
    typeof to === "string" &&
    typeof bodySha256 === "string" &&
    byKey.has(`msg.decision.prompt:${id}`) &&
    messageDecision(
      { event: (key) => byKey.get(key) },
      { bodySha256, from, id, open: true, sentSeq: Number(row.sent_seq), to },
    )?.status === "pending"
  );
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function transportWakeId(event: StoredEvent): string | undefined {
  return text(event.kind.startsWith("notice.") ? event.payload.id : event.payload.wake);
}

function transportCandidate(event: StoredEvent): boolean {
  return (
    TRANSPORT_KINDS.has(event.kind) &&
    typeof event.payload.role === "string" &&
    (event.kind === "wake.rearmed" || transportWakeId(event) !== undefined)
  );
}

function supplyTransport(
  events: readonly StoredEvent[],
  index: ProjectionIndex,
  keepMessageIds: ReadonlySet<string>,
): { keepWakeIds: Set<string>; liveWakeRoles: Set<string>; retireWakeSequences: Set<number> } {
  const transport = events.filter(transportCandidate);
  const keepWakeIds = new Set<string>();
  const liveWakeRoles = new Set<string>();
  const lastClaim = new Map<string, StoredEvent>();
  const lastAttempt = new Map<string, StoredEvent>();
  const addWake = (wake: unknown) => {
    if (typeof wake === "string") {
      keepWakeIds.add(wake);
    }
  };
  for (const row of index.rows("wake_state")) {
    if (row.pending === 1 || row.outstanding != null) {
      liveWakeRoles.add(String(row.role));
      addWake(row.outstanding);
    }
  }
  for (const row of index.rows("message_wakes")) {
    if (typeof row.message_id === "string" && keepMessageIds.has(row.message_id)) {
      addWake(row.wake_id);
    }
  }
  for (const event of transport) {
    const wake = transportWakeId(event);
    if (wake !== undefined && keepWakeIds.has(wake)) {
      liveWakeRoles.add(String(event.payload.role));
    }
    if (event.kind === "wake.claimed") {
      lastClaim.set(String(event.payload.role), event);
    }
    if (event.kind === "wake.claimed" || event.kind === "wake.guarded") {
      lastAttempt.set(String(event.payload.role), event);
    }
  }
  for (const role of liveWakeRoles) {
    for (const event of [lastClaim.get(role), lastAttempt.get(role)]) {
      if (event !== undefined) {
        addWake(transportWakeId(event));
      }
    }
  }
  const legacyReminders = new Set(
    events
      .filter(({ kind }) => kind === "reminder.claimed")
      .flatMap(({ payload }) => (typeof payload.id === "string" ? [payload.id] : [])),
  );
  const retireWakeSequences = new Set<number>();
  for (const event of transport) {
    const role = String(event.payload.role);
    const wake = transportWakeId(event);
    // Earlier rearms cannot affect the role after its last preserved claim.
    const laterRearm =
      event.kind === "wake.rearmed" &&
      liveWakeRoles.has(role) &&
      event.seq > (lastClaim.get(role)?.seq ?? Infinity);
    const legacyBoundary =
      event.kind.startsWith("notice.") && wake !== undefined && legacyReminders.has(wake);
    if (
      !laterRearm &&
      !legacyBoundary &&
      codexWakeProof(event) === undefined &&
      (wake === undefined || !keepWakeIds.has(wake))
    ) {
      retireWakeSequences.add(event.seq);
    }
  }
  return { keepWakeIds, liveWakeRoles, retireWakeSequences };
}

/** Build one exact, read-only retirement scope from a complete replay. */
export function generationResetScope(
  store: Reader,
  exact?: RetainedBodyRetirement,
): GenerationResetScope {
  const events = store.events();
  const byKey = new Map(events.map((event) => [event.key, event]));
  const originals = new Map(
    events.flatMap((event) => {
      const { kind, payload } = event;
      return (kind === "msg.sent" || kind === "msg.imported") && typeof payload.id === "string"
        ? [[payload.id, event] as const]
        : [];
    }),
  );
  if (exact !== undefined) {
    const original = originals.get(exact.id);
    const citation = events.find(({ seq }) => seq === exact.retentionSeq);
    const reason = citation?.payload.reason;
    ensure(
      original !== undefined &&
        typeof original.payload.body === "string" &&
        original.payload.bodySha256 === exact.bodySha256 &&
        sha256(original.payload.body) === exact.bodySha256 &&
        citation?.kind === "work.retained" &&
        citation.seq > original.seq &&
        citation.hash === exact.retentionHash &&
        typeof reason === "string" &&
        [...messageReferenceTokens(reason)].includes(exact.id),
      "history-prune-retained-body-proof-mismatch",
    );
  }
  const keepMessageIds = new Set<string>();
  const needed: string[] = [];
  const add = (id: string) => {
    if (originals.has(id) && !keepMessageIds.has(id)) {
      keepMessageIds.add(id);
      needed.push(id);
    }
  };
  for (const row of store.index.rows("messages")) {
    const id = text(row.id);
    const original = id === undefined ? undefined : originals.get(id);
    if (
      id !== undefined &&
      (row.unconfirmed === 1 ||
        !TERMINAL_MESSAGES.has(String(row.state)) ||
        (original !== undefined && pendingMessageDecision(row, original, byKey)))
    ) {
      add(id);
    }
  }
  const outstanding = new Set(
    store.index
      .rows("wake_state")
      .map((row) => row.outstanding)
      .filter((value) => typeof value === "string"),
  );
  for (const event of events) {
    if (TRANSPORT_KINDS.has(event.kind) && outstanding.has(transportWakeId(event) ?? "")) {
      visitReferences(event.payload.messages, add);
    }
  }
  liveLedgerReferences(store.index, events, add, exact);
  for (let offset = 0; offset < needed.length; offset++) {
    const id = needed[offset]!;
    const row = store.index.get("messages", [id]);
    visitReferences(row?.body, add);
    for (const cell of [row?.links, row?.evidence, row?.transfer, row?.superseded_by]) {
      visitCellReferences(cell, add);
    }
  }

  const retireMessageIds = new Set<string>();
  let retireBodyBytes = 0;
  for (const [id, event] of originals) {
    const { body } = event.payload;
    if (exact !== undefined && id !== exact.id) {
      keepMessageIds.add(id);
    } else if (!keepMessageIds.has(id) && typeof body === "string") {
      retireMessageIds.add(id);
      retireBodyBytes += Buffer.byteLength(body, "utf8");
    }
  }
  ensure(
    exact === undefined || retireMessageIds.has(exact.id),
    "history-prune-retained-body-still-protected",
  );
  const transport = supplyTransport(events, store.index, keepMessageIds);
  if (exact !== undefined) {
    transport.retireWakeSequences.clear();
  }
  const footprint = { ...transport, keepMessageIds };
  const protectedWithoutBody = [...keepMessageIds]
    .filter((id) => typeof originals.get(id)?.payload.body !== "string")
    .sort();
  const inventory: GenerationResetInventory = {
    active: generationResetActiveState(store, footprint),
    head: store.head(),
    messages: {
      keep: digest([...keepMessageIds]),
      protectedWithoutBody,
      retire: digest([...retireMessageIds]),
      retireBodyBytes,
    },
    transport: {
      keep: digest(
        events
          .filter(
            (event) => transportCandidate(event) && !transport.retireWakeSequences.has(event.seq),
          )
          .map(({ seq }) => seq),
      ),
      retire: digest([...transport.retireWakeSequences]),
    },
  };
  return { ...footprint, inventory, retireMessageIds };
}
