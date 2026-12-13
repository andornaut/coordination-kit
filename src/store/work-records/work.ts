// Work records over the store: start, stage evidence, block, ready and finish for each approved
// work item, keyed by (repository, work ID). Approval, owner and scope stay in the work file on the
// repository's `main`; the store holds only live progress. Every function trusts its `actor`: the
// CLI applies the registry fence and the repository owner check first (src/work/live.ts).

import { isDeepStrictEqual as equal } from "node:util";

import type { Store } from "../db.ts";
import { payloadText as text, sha256 } from "../eventCodec.ts";
import type { ProjectionIndex, ProjectionRow } from "../projectionIndex.ts";
import { WORK_KINDS } from "../projections/work.ts";
import { secretShape } from "../secrets.ts";
import { type Actor, ensure, type JsonObject, type WorkRef } from "../types.ts";

export const WORK_STAGES = ["implemented", "merged", "verified", "published", "deployed"] as const;
export type WorkStage = (typeof WORK_STAGES)[number];
export type WorkState = "recorded" | "started" | "blocked" | "ready" | "finished";
/** The work file statuses `work finish` accepts; a finish without a recorded status is `done`. */
export const FINISH_STATUSES = ["done", "superseded", "cancelled"] as const;
export type FinishStatus = (typeof FINISH_STATUSES)[number];
/** `<prefix>-` and a zero-padded sequence, as in the work-file convention. */
export const WORK_ID = /^[a-z][a-z0-9]*-\d{4,}$/;
const REPOSITORY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** A Git object name: abbreviated (7 or more) up to a full SHA-1 or SHA-256, lower case. */
export const SHA = /^[0-9a-f]{7,64}$/;
const MAX_TEXT = 2000;

export interface WorkEvidence {
  readonly stage: WorkStage;
  readonly sha: string;
  readonly ref: string | null;
  /** `approval-ledger` for imported evidence, else null. */
  readonly source: string | null;
  /** The approval-ledger entry an imported event came from, else null. */
  readonly entry: string | null;
  readonly at: string;
  readonly actor: string | null;
}

interface WorkRetained {
  readonly owner: string | null;
  readonly reason: string;
  readonly nextBoundary: string;
  readonly source: string | null;
  readonly entry: string | null;
  readonly at: string;
}

interface WorkBlock {
  readonly reason: string;
  readonly owner: string | null;
  readonly at: string;
}

export interface WorkRecord extends WorkRef {
  readonly repositoryContinuity?: {
    readonly conflict: boolean;
    readonly records: readonly WorkRecord[];
  };
  readonly dispatch?: string;
  /** The owner recorded at start or finish; null for a record made only by import. */
  readonly owner: string | null;
  readonly state: WorkState;
  readonly parent: WorkRef | null;
  readonly children: readonly WorkRef[];
  readonly startedAt: string | null;
  readonly pairedFinishRepository?: string;
  readonly readyAt: string | null;
  readonly finishedAt: string | null;
  /** The work file status the finish recorded; null until finished. */
  readonly finishedStatus: FinishStatus | null;
  /** The successor IDs a superseded finish cites, in ID order; empty otherwise. */
  readonly successors: readonly string[];
  readonly block: WorkBlock | null;
  readonly evidence: readonly WorkEvidence[];
  readonly retained: readonly WorkRetained[];
  readonly updatedAt: string;
}

export function displayWork(record: WorkRecord, publicName: (role: string) => string): WorkRecord {
  const role = (value: string | null) => (value === null ? null : publicName(value));
  return {
    ...record,
    block: record.block && { ...record.block, owner: role(record.block.owner) },
    evidence: record.evidence.map((item) => ({ ...item, actor: role(item.actor) })),
    owner: role(record.owner),
    ...(record.repositoryContinuity && {
      repositoryContinuity: {
        ...record.repositoryContinuity,
        records: record.repositoryContinuity.records.map((item) => displayWork(item, publicName)),
      },
    }),
    retained: record.retained.map((item) => ({ ...item, owner: role(item.owner) })),
  };
}

type Row = ProjectionRow;
type Reader = Pick<Store, "index" | "event">;

/** One line of free text: non-empty, bounded and not secret-shaped. */
export function workText(value: string, code: string): string {
  ensure(value.trim() !== "" && value.length <= MAX_TEXT && !/[\r\n]/.test(value), code);
  ensure(secretShape(value) === null, "secret-shaped-text");
  return value;
}

export function checkRef(ref: WorkRef): WorkRef {
  ensure(REPOSITORY_NAME.test(ref.repository), "invalid-repository");
  ensure(WORK_ID.test(ref.id), "invalid-work-id");
  return { id: ref.id, repository: ref.repository };
}

function workRow(index: ProjectionIndex, ref: WorkRef): Row | undefined {
  return index.get("work", [ref.repository, ref.id]);
}

const nullable = (row: Row, key: string): string | null => (row[key] as string | null) ?? null;

function finishKey(ref: WorkRef): string {
  return `work.finished:${ref.repository}:${ref.id}`;
}

/** The status and successors a finish event records; a payload without `status` is `done`. */
function finishOutcome(
  store: Reader,
  ref: WorkRef,
): Pick<WorkRecord, "finishedStatus" | "successors"> {
  const payload = store.event(finishKey(ref))?.payload;
  if (payload === undefined) {
    return { finishedStatus: "done", successors: [] };
  }
  const status = text(payload, "status") ?? "done";
  const successors = Array.isArray(payload.successors) ? payload.successors : [];
  return {
    finishedStatus: (FINISH_STATUSES as readonly string[]).includes(status)
      ? (status as FinishStatus)
      : "done",
    successors: successors.filter((id): id is string => typeof id === "string"),
  };
}

function workKey(repository: string, id: string): string {
  return `${repository}\n${id}`;
}

function relatedWork(index: ProjectionIndex) {
  const byWork = (rows: readonly Row[]) =>
    Map.groupBy(rows, (row) => workKey(row.repository as string, row.id as string));
  const evidence = byWork(
    [...index.rows("work_evidence")].sort((a, b) => Number(a.seq) - Number(b.seq)),
  );
  const retained = byWork(
    [...index.rows("work_retained")].sort((a, b) => Number(a.seq) - Number(b.seq)),
  );
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const children = Map.groupBy(
    index
      .rows("work")
      .filter(({ parent_id, parent_repository }) => parent_repository != null && parent_id != null)
      .sort(
        (a, b) =>
          order(a.repository as string, b.repository as string) ||
          order(a.id as string, b.id as string),
      ),
    (row) => workKey(row.parent_repository as string, row.parent_id as string),
  );
  return { children, evidence, retained };
}

/** The record of one work item from a verified store index. */
export function readWorkRecord(store: Reader, ref: WorkRef): WorkRecord | null {
  const row = workRow(store.index, ref);
  if (row === undefined) {
    return null;
  }
  return workView(store, row, ref, relatedWork(store.index));
}

export function distinctWorkRefs(incoming: readonly WorkRef[]): WorkRef[] {
  return [
    ...new Map(incoming.map((child) => [workKey(child.repository, child.id), child])).values(),
  ].sort((a, b) => a.repository.localeCompare(b.repository) || a.id.localeCompare(b.id));
}

/** Combine the read view of one checkout while keeping its exact underlying records inspectable. */
export function projectRepositoryWork(
  current: WorkRef,
  records: readonly WorkRecord[],
  incoming: readonly WorkRef[],
): WorkRecord | null {
  const first = records[0];
  if (first === undefined) {
    return null;
  }
  const children = distinctWorkRefs(incoming);
  const second = records[1];
  const paired =
    records.length === 2 &&
    second !== undefined &&
    first.pairedFinishRepository === second.repository &&
    second.pairedFinishRepository === first.repository &&
    first.finishedStatus === "done" &&
    second.finishedStatus === "done" &&
    compatibleFinishRecords(first, second);
  const conflict = records.length > 1 && !paired;
  const updatedAt = records.reduce(
    (latest, row) => (row.updatedAt > latest ? row.updatedAt : latest),
    first.updatedAt,
  );
  return {
    ...first,
    ...current,
    children,
    ...(records.length > 1 && {
      evidence: records.flatMap((row) => row.evidence).sort((a, b) => a.at.localeCompare(b.at)),
      retained: records.flatMap((row) => row.retained),
      updatedAt,
    }),
    ...(conflict && {
      block: { at: updatedAt, owner: null, reason: "work-repository-conflict" },
      finishedAt: null,
      finishedStatus: null,
      owner: records.every((row) => row.owner === first.owner) ? first.owner : null,
      parent: null,
      readyAt: null,
      state: "blocked" as const,
      successors: [],
    }),
    repositoryContinuity: { conflict, records },
  };
}

/** Read parent records and incoming links even when an equivalent parent has no row. */
export function readRepositoryWork(
  store: Reader,
  current: WorkRef,
  previous: WorkRef,
): { record: WorkRecord | null; children: readonly WorkRef[] } {
  const related = relatedWork(store.index);
  const refs = [current, previous];
  const records = refs.flatMap((ref) => {
    const row = workRow(store.index, ref);
    return row === undefined ? [] : [workView(store, row, ref, related)];
  });
  const incoming = refs.flatMap((ref) =>
    (related.children.get(workKey(ref.repository, ref.id)) ?? []).map((row) => ({
      id: row.id as string,
      repository: row.repository as string,
    })),
  );
  return {
    children: distinctWorkRefs(incoming),
    record: projectRepositoryWork(current, records, incoming),
  };
}

function workView(
  store: Reader,
  row: Row,
  ref: WorkRef,
  related: ReturnType<typeof relatedWork>,
): WorkRecord {
  const key = workKey(ref.repository, ref.id);
  const parentRepository = nullable(row, "parent_repository");
  const parentId = nullable(row, "parent_id");
  const finishedAt = nullable(row, "finished_at");
  const dispatch = nullable(row, "dispatch");
  const paired = finishedAt === null ? undefined : pairedFinishRepository(store, ref);
  return {
    block: row.block == null ? null : (JSON.parse(row.block as string) as WorkBlock),
    children: (related.children.get(key) ?? []).map((child) => ({
      id: child.id as string,
      repository: child.repository as string,
    })),
    evidence: (related.evidence.get(key) ?? []).map((item) => ({
      actor: nullable(item, "actor"),
      at: item.at as string,
      entry: nullable(item, "entry"),
      ref: nullable(item, "ref"),
      sha: item.sha as string,
      source: nullable(item, "source"),
      stage: item.stage as WorkStage,
    })),
    finishedAt,
    ...(finishedAt === null ? { finishedStatus: null, successors: [] } : finishOutcome(store, ref)),
    ...(dispatch === null ? {} : { dispatch }),
    id: ref.id,
    owner: nullable(row, "owner"),
    ...(paired === undefined ? {} : { pairedFinishRepository: paired }),
    parent:
      parentRepository === null || parentId === null
        ? null
        : { id: parentId, repository: parentRepository },
    readyAt: nullable(row, "ready_at"),
    repository: ref.repository,
    retained: (related.retained.get(key) ?? []).map((item) => ({
      at: item.at as string,
      entry: nullable(item, "entry"),
      nextBoundary: item.next_boundary as string,
      owner: nullable(item, "owner"),
      reason: item.reason as string,
      source: nullable(item, "source"),
    })),
    startedAt: nullable(row, "started_at"),
    state: row.state as WorkState,
    updatedAt: row.updated_at as string,
  };
}

/** Every work record in the store, keyed `repository\nid`. */
export function readWorkRecords(store: Reader): Map<string, WorkRecord> {
  const records = new Map<string, WorkRecord>();
  const related = relatedWork(store.index);
  for (const row of store.index.rows("work")) {
    const ref = { id: row.id as string, repository: row.repository as string };
    records.set(workKey(ref.repository, ref.id), workView(store, row, ref, related));
  }
  return records;
}

export interface WorkWrite {
  readonly record: WorkRecord;
  /** True when the same command was already recorded; nothing was written. */
  readonly duplicate: boolean;
}

function result(store: Store, ref: WorkRef, duplicate: boolean): WorkWrite {
  return { duplicate, record: readWorkRecord(store, ref)! };
}

function updatedSeq(store: Store, ref: WorkRef): number {
  return Number(workRow(store.index, ref)?.updated_seq ?? 0);
}

/** `work.started`, once per item. A repeat with the same parent is a duplicate. */
export function startWork(
  store: Store,
  actor: Actor,
  input: {
    readonly ref: WorkRef;
    readonly owner: string;
    readonly parent: WorkRef | null;
    readonly dispatch?: string;
  },
): WorkWrite {
  const ref = checkRef(input.ref);
  const parent = input.parent === null ? null : checkRef(input.parent);
  const dispatch = input.dispatch?.trim();
  ensure(
    dispatch === undefined ||
      (dispatch.length > 0 && dispatch.length <= 512 && !/[\r\n]/u.test(dispatch)),
    "invalid-dispatch",
  );
  ensure(
    parent === null || parent.repository !== ref.repository || parent.id !== ref.id,
    "invalid-parent",
  );
  return store.transaction(() => {
    const existing = readWorkRecord(store, ref);
    if (existing?.startedAt != null) {
      const same =
        (existing.parent === null && parent === null) ||
        (existing.parent !== null &&
          parent !== null &&
          existing.parent.repository === parent.repository &&
          existing.parent.id === parent.id);
      ensure(same, "parent-conflict");
      ensure(dispatch === undefined || existing.dispatch === dispatch, "dispatch-conflict");
      return { duplicate: true, record: existing };
    }
    ensure(existing?.finishedAt == null, "work-finished");
    store.append({
      actor,
      key: `work.started:${ref.repository}:${ref.id}`,
      kind: "work.started",
      payload: {
        ...ref,
        ...(dispatch === undefined ? {} : { dispatch }),
        owner: input.owner,
        parent: parent === null ? null : { id: parent.id, repository: parent.repository },
      },
    });
    return result(store, ref, false);
  });
}

export interface EvidenceInput {
  readonly ref: WorkRef;
  readonly stage: WorkStage;
  readonly sha: string;
  readonly evidenceRef?: string | null;
  readonly source?: string | null;
  readonly entry?: string | null;
}

/** The idempotency key of one stage record: the same stage, commit and reference record once. */
export function evidenceKey(input: EvidenceInput): string {
  return `work.evidence:${input.ref.repository}:${input.ref.id}:${input.stage}:${input.sha}:${sha256(
    input.evidenceRef ?? "",
  ).slice(0, 16)}`;
}

function checkEvidence(input: EvidenceInput): EvidenceInput {
  checkRef(input.ref);
  ensure((WORK_STAGES as readonly string[]).includes(input.stage), "invalid-stage");
  ensure(SHA.test(input.sha), "invalid-sha");
  if (input.evidenceRef != null) {
    ensure(input.evidenceRef.length <= 512, "invalid-ref");
    workText(input.evidenceRef, "invalid-ref");
  }
  return input;
}

/** `work.evidence`: a stage commit with an optional reference. Allowed after finish. */
export function recordEvidence(store: Store, actor: Actor, input: EvidenceInput): WorkWrite {
  checkEvidence(input);
  return store.transaction(() => {
    const appended = store.append({
      actor,
      key: evidenceKey(input),
      kind: "work.evidence",
      payload: {
        ...input.ref,
        entry: input.entry ?? null,
        ref: input.evidenceRef ?? null,
        sha: input.sha,
        source: input.source ?? null,
        stage: input.stage,
      },
    });
    return result(store, input.ref, appended.duplicate);
  });
}

/** `work.blocked`; the same open block again is a duplicate, a changed one replaces it. */
export function blockWork(
  store: Store,
  actor: Actor,
  input: { readonly ref: WorkRef; readonly reason: string; readonly owner: string | null },
): WorkWrite {
  const ref = checkRef(input.ref);
  workText(input.reason, "invalid-reason");
  return store.transaction(() => {
    const existing = readWorkRecord(store, ref);
    ensure(existing?.finishedAt == null, "work-finished");
    if (existing?.block?.reason === input.reason && existing.block.owner === input.owner) {
      return { duplicate: true, record: existing };
    }
    store.append({
      actor,
      key: `work.blocked:${ref.repository}:${ref.id}:${updatedSeq(store, ref)}`,
      kind: "work.blocked",
      payload: { ...ref, blockOwner: input.owner, reason: input.reason },
    });
    return result(store, ref, false);
  });
}

/** `work.unblocked`; an item with no open block is a duplicate. */
export function unblockWork(
  store: Store,
  actor: Actor,
  input: { readonly ref: WorkRef },
): WorkWrite {
  const ref = checkRef(input.ref);
  return store.transaction(() => {
    const existing = readWorkRecord(store, ref);
    ensure(existing !== null, "work-unknown");
    if (existing.block === null) {
      return { duplicate: true, record: existing };
    }
    store.append({
      actor,
      key: `work.unblocked:${ref.repository}:${ref.id}:${updatedSeq(store, ref)}`,
      kind: "work.unblocked",
      payload: { ...ref },
    });
    return result(store, ref, false);
  });
}

/** `work.ready`: started, not blocked and not finished. Ready again is a duplicate. */
export function readyWork(store: Store, actor: Actor, input: { readonly ref: WorkRef }): WorkWrite {
  const ref = checkRef(input.ref);
  return store.transaction(() => {
    const existing = readWorkRecord(store, ref);
    ensure(existing?.startedAt != null, "work-not-started");
    ensure(existing.finishedAt === null, "work-finished");
    ensure(existing.block === null, "work-blocked");
    if (existing.readyAt !== null) {
      return { duplicate: true, record: existing };
    }
    store.append({
      actor,
      key: `work.ready:${ref.repository}:${ref.id}:${updatedSeq(store, ref)}`,
      kind: "work.ready",
      payload: { ...ref },
    });
    return result(store, ref, false);
  });
}

export interface FinishInput {
  readonly ref: WorkRef;
  readonly owner: string;
  /** The work file status; `done` when omitted. */
  readonly status?: FinishStatus;
  /** The work items that supersede this one; required, and only allowed, for `superseded`. */
  readonly successors?: readonly string[];
}

/**
 * `work.finished`, once per item; it closes any open block. A `done` finish records
 * `{repository, id, owner}`; `superseded` adds `status` and the sorted `successors`, and
 * `cancelled` adds `status`.
 */
export function finishWork(store: Store, actor: Actor, input: FinishInput): WorkWrite {
  const ref = checkRef(input.ref);
  const status = input.status ?? "done";
  ensure((FINISH_STATUSES as readonly string[]).includes(status), "invalid-finish-status");
  const successors = [...new Set(input.successors ?? [])].sort();
  if (status === "superseded") {
    ensure(successors.length > 0, "successor-missing");
  } else {
    ensure(successors.length === 0, "invalid-successor");
  }
  ensure(
    successors.every((id) => WORK_ID.test(id) && id !== ref.id),
    "invalid-successor",
  );
  return store.transaction(() => {
    const appended = store.append({
      actor,
      key: finishKey(ref),
      kind: "work.finished",
      payload: {
        ...ref,
        owner: input.owner,
        ...(status === "done" ? {} : { status }),
        ...(status === "superseded" ? { successors } : {}),
      },
    });
    return result(store, ref, appended.duplicate);
  });
}

function compatibleFinishRecords(current: WorkRecord, previous: WorkRecord): boolean {
  return (
    current.owner !== null &&
    current.owner === previous.owner &&
    current.startedAt !== null &&
    previous.startedAt !== null &&
    current.block === null &&
    previous.block === null &&
    current.state === previous.state &&
    (current.readyAt === null) === (previous.readyAt === null) &&
    equal(current.parent, previous.parent)
  );
}

function pairedFinishRepository(store: Reader, ref: WorkRef): string | undefined {
  const first = store.event(finishKey(ref));
  const peer = first?.payload.pairedRepository;
  if (first?.kind !== "work.finished" || typeof peer !== "string" || peer === ref.repository) {
    return undefined;
  }
  const second = store.event(finishKey({ ...ref, repository: peer }));
  const owner = first.payload.owner;
  return second?.kind === "work.finished" &&
    first.actor.role === owner &&
    first.actor.worker === undefined &&
    first.actor.nativeId !== null &&
    equal(first.actor, second.actor) &&
    first.at === second.at &&
    Math.abs(first.seq - second.seq) === 1 &&
    equal(first.payload, { ...ref, owner, pairedRepository: peer }) &&
    equal(second.payload, { ...ref, owner, pairedRepository: ref.repository, repository: peer })
    ? peer
    : undefined;
}

/** Finish both started references with one journal transaction and reciprocal receipts. */
export function finishRepositoryWork(
  store: Store,
  actor: Actor,
  current: WorkRef,
  previous: WorkRef,
  owner: string,
): WorkWrite {
  checkRef(current);
  checkRef(previous);
  ensure(
    current.id === previous.id &&
      current.repository !== previous.repository &&
      actor.role === owner &&
      actor.nativeId !== null &&
      actor.worker === undefined,
    "work-repository-conflict",
  );
  return store.transaction(() => {
    const refs = [current, previous] as const;
    const { record } = readRepositoryWork(store, current, previous);
    const [left, right] = record?.repositoryContinuity?.records ?? [];
    ensure(
      left &&
        right &&
        left.owner === owner &&
        compatibleFinishRecords(left, right) &&
        refs.every((ref) => {
          const start = store.event(`work.started:${ref.repository}:${ref.id}`);
          return (
            start?.kind === "work.started" &&
            start.payload.repository === ref.repository &&
            start.payload.id === ref.id &&
            start.payload.owner === owner &&
            start.actor.role === owner
          );
        }),
      "work-repository-conflict",
    );
    if (left.state === "finished") {
      ensure(record?.repositoryContinuity?.conflict === false, "work-repository-conflict");
      return { duplicate: true, record };
    }
    ensure(left.state === "started" || left.state === "ready", "work-repository-conflict");
    const at = store.now();
    for (const [index, ref] of refs.entries()) {
      ensure(
        !store.append({
          actor,
          at,
          key: finishKey(ref),
          kind: "work.finished",
          payload: { ...ref, owner, pairedRepository: refs[index === 0 ? 1 : 0].repository },
        }).duplicate,
        "work-repository-conflict",
      );
    }
    const finished = readRepositoryWork(store, current, previous).record;
    ensure(finished?.repositoryContinuity?.conflict === false, "work-repository-conflict");
    return { duplicate: false, record: finished };
  });
}

export interface RetainedInput {
  readonly ref: WorkRef;
  readonly owner: string | null;
  readonly reason: string;
  readonly nextBoundary: string;
  readonly source: string;
  readonly entry: string | null;
}

export function retainedKey(input: RetainedInput): string {
  return `work.retained:${input.ref.repository}:${input.ref.id}:${sha256(
    `${input.source}\n${input.entry ?? ""}\n${input.reason}`,
  ).slice(0, 32)}`;
}

/** `work.retained`: an open item with an owner, reason and next boundary (import only). */
export function retainWorkItem(store: Store, actor: Actor, input: RetainedInput): WorkWrite {
  checkRef(input.ref);
  return store.transaction(() => {
    const appended = store.append({
      actor,
      key: retainedKey(input),
      kind: "work.retained",
      payload: {
        ...input.ref,
        entry: input.entry,
        nextBoundary: input.nextBoundary,
        owner: input.owner,
        reason: input.reason,
        source: input.source,
      },
    });
    return result(store, input.ref, appended.duplicate);
  });
}

export interface WorkHistoryEntry {
  readonly seq: number;
  readonly kind: string;
  readonly at: string;
  readonly actor: string | null;
  readonly worker: string | null;
  readonly payload: JsonObject;
}

/** Every work event of one item, in seq order. */
export function workHistory(store: Store, ref: WorkRef): WorkHistoryEntry[] {
  checkRef(ref);
  return store
    .events({ kinds: WORK_KINDS })
    .filter(({ payload }) => payload.repository === ref.repository && payload.id === ref.id)
    .map((event) => ({
      actor: event.actor.role,
      at: event.at,
      kind: event.kind,
      payload: event.payload,
      seq: event.seq,
      worker: event.actor.worker ?? null,
    }));
}
