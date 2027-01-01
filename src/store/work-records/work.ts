// Work records over the store: take, drop, block and finish for each work-file item, keyed
// by (project, work ID); the key's field is `repository`, as events have always recorded it. The
// first take records the start. A done finish records the released commit. Approval, owner and
// scope are authoritative in the work file on the project's default branch; the store holds
// progress, assignment and finish receipts. Every function trusts its `actor`: the CLI identifies
// the caller and applies the owner and running checks first (src/work/live.ts).

import { randomUUID } from "node:crypto";

import { WORK_ID } from "../../core/ids.ts";
import { isLine, MAX_REASON } from "../../core/limits.ts";
import type { Store } from "../db.ts";
import { payloadText as text } from "../eventCodec.ts";
import { closeWorkStarts } from "../messages/messages.ts";
import type { ProjectionIndex, ProjectionRow } from "../projectionIndex.ts";
import { WORK_KINDS } from "../projections/work.ts";
import { secretShape } from "../secrets.ts";
import {
  type Actor,
  ensure,
  type JsonObject,
  ReasonedStoreError,
  reasonLine,
  type StoredEvent,
  type WorkRef,
} from "../types.ts";
import { type Author, recordedAuthor } from "./author.ts";

type WorkState = "recorded" | "started" | "blocked" | "finished";
/** The statuses a closed work-file item records; a finish without a recorded status is `done`. */
export const FINISH_STATUSES = ["done", "superseded", "cancelled"] as const;
export type FinishStatus = (typeof FINISH_STATUSES)[number];
/** The project ID of a record, also of an old one: configured IDs are shorter and have fewer characters. */
const REPOSITORY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** A Git object name: abbreviated (7 or more) up to a full SHA-1 or SHA-256, lower case. */
export const SHA = /^[0-9a-f]{7,64}$/;

interface WorkBlock {
  readonly reason: string;
  readonly owner: string | null;
  readonly at: string;
}

/** A session that has or had an item. */
interface Assignee {
  readonly session: string;
  readonly harness: string;
  readonly conversation: string;
  readonly takenAt: string;
}

/** One finding of a reviewer. */
export interface Finding {
  readonly id: string;
  readonly severity: "blocking" | "advisory";
  readonly location: string;
  readonly condition: string;
  readonly expected: string;
  readonly actual: string;
}

/** What a reviewer said of the change from `base` to `head`. */
export interface WorkReview {
  readonly verdict: "pass" | "changes-required";
  readonly findings: readonly Finding[];
  readonly base: string;
  readonly head: string;
  /** The paths that the commits of the change touch, without the item's work file. */
  readonly paths: readonly string[];
  readonly harness: string;
}

type RecordedReview = WorkReview & { readonly at: string };

export interface WorkRecord extends WorkRef {
  /** The owner recorded at start or finish; null for a record made only by import. */
  readonly owner: string | null;
  readonly state: WorkState;
  readonly parent: WorkRef | null;
  readonly children: readonly WorkRef[];
  readonly startedAt: string | null;
  /** The Git author of the start; null when it has none. */
  readonly startedBy: Author | null;
  readonly finishedAt: string | null;
  /** The work file status the finish recorded; null until finished. */
  readonly finishedStatus: FinishStatus | null;
  /** The successor IDs a superseded finish cites, in ID order; empty otherwise. */
  readonly successors: readonly string[];
  readonly block: WorkBlock | null;
  /** The released commit a done finish records; null otherwise. */
  readonly commit: string | null;
  /** The session the item is assigned to; null when none is. */
  readonly assignee: Assignee | null;
  /** The sessions that had the item before, oldest first. */
  readonly previous: readonly (Assignee & { readonly droppedAt: string })[];
  /** The latest review; absent without one. */
  readonly review?: RecordedReview;
  readonly updatedAt: string;
}

type Row = ProjectionRow;
type Reader = Pick<Store, "index" | "event">;

/** One line of free text: non-empty, at most `max` characters and not secret-shaped. */
export function workText(value: string, max: number, code: string): string {
  ensure(isLine(value, max), code);
  ensure(secretShape(value) === null, "text-secret");
  return value;
}

/** `ref` when it names a work item; an invalid project or ID is refused with a reason naming it. */
export function checkRef(ref: WorkRef): WorkRef {
  if (typeof ref.repository !== "string" || !REPOSITORY_NAME.test(ref.repository)) {
    throw new ReasonedStoreError(
      "repository-invalid",
      reasonLine(`${String(ref.repository)} is not a project ID`),
    );
  }
  if (typeof ref.id !== "string" || !WORK_ID.test(ref.id)) {
    throw new ReasonedStoreError(
      "work-id-invalid",
      reasonLine(`${String(ref.id)} in ${ref.repository} is not a work ID, such as ck-0001`),
    );
  }
  return { id: ref.id, repository: ref.repository };
}

function workRow(index: ProjectionIndex, ref: WorkRef): Row | undefined {
  return index.get("work", [ref.repository, ref.id]);
}

const nullable = (row: Row, key: string): string | null => (row[key] as string | null) ?? null;

/** The store key of an item's one start. */
export function startKey(ref: WorkRef): string {
  return `work.started:${ref.repository}:${ref.id}`;
}

/** The Git author a start event records, if any. */
export function startAuthor(event: StoredEvent | undefined): Author | undefined {
  return recordedAuthor(event?.payload.author);
}

function finishKey(ref: WorkRef): string {
  return `work.finished:${ref.repository}:${ref.id}`;
}

/**
 * The status, successors and released commit a finish event records; a payload without `status`
 * is `done`.
 */
function finishOutcome(
  store: Reader,
  ref: WorkRef,
): Pick<WorkRecord, "finishedStatus" | "successors"> & { readonly sha: string | null } {
  const payload = store.event(finishKey(ref))?.payload;
  if (payload === undefined) {
    return { finishedStatus: "done", sha: null, successors: [] };
  }
  const status = text(payload, "status") ?? "done";
  const successors = Array.isArray(payload.successors) ? payload.successors : [];
  return {
    finishedStatus: (FINISH_STATUSES as readonly string[]).includes(status)
      ? (status as FinishStatus)
      : "done",
    sha: text(payload, "sha"),
    successors: successors.filter((id): id is string => typeof id === "string"),
  };
}

function workKey(repository: string, id: string): string {
  return `${repository}\n${id}`;
}

/** Each item's children, by `workKey` of the parent, in repository and ID order. */
function childrenByParent(index: ProjectionIndex): Map<string, Row[]> {
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return Map.groupBy(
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
}

/** The record of one work item from a verified store index. */
export function readWorkRecord(store: Reader, ref: WorkRef): WorkRecord | null {
  const row = workRow(store.index, ref);
  if (row === undefined) {
    return null;
  }
  return workView(store, row, ref, childrenByParent(store.index));
}

function workView(
  store: Reader,
  row: Row,
  ref: WorkRef,
  children: ReadonlyMap<string, readonly Row[]>,
): WorkRecord {
  const key = workKey(ref.repository, ref.id);
  const parentRepository = nullable(row, "parent_repository");
  const parentId = nullable(row, "parent_id");
  const finishedAt = nullable(row, "finished_at");
  const assignee = nullable(row, "assignee");
  const finish = finishedAt === null ? null : finishOutcome(store, ref);
  return {
    assignee:
      assignee === null
        ? null
        : {
            conversation: row.assignee_conversation as string,
            harness: row.assignee_harness as string,
            session: assignee,
            takenAt: row.taken_at as string,
          },
    block: row.block == null ? null : (JSON.parse(row.block as string) as WorkBlock),
    children: (children.get(key) ?? []).map((child) => ({
      id: child.id as string,
      repository: child.repository as string,
    })),
    commit: finish?.finishedStatus === "done" ? finish.sha : null,
    finishedAt,
    finishedStatus: finish?.finishedStatus ?? null,
    id: ref.id,
    owner: nullable(row, "owner"),
    parent:
      parentRepository === null || parentId === null
        ? null
        : { id: parentId, repository: parentRepository },
    previous: JSON.parse((row.previous as string | null) ?? "[]") as WorkRecord["previous"],
    repository: ref.repository,
    ...(row.review == null ? {} : { review: JSON.parse(row.review as string) as RecordedReview }),
    startedAt: nullable(row, "started_at"),
    startedBy: startAuthor(store.event(startKey(ref))) ?? null,
    state: row.state as WorkState,
    successors: finish?.successors ?? [],
    updatedAt: row.updated_at as string,
  };
}

/** Every work record in the store, keyed `repository\nid`. */
export function readWorkRecords(store: Reader): Map<string, WorkRecord> {
  const records = new Map<string, WorkRecord>();
  const children = childrenByParent(store.index);
  for (const row of store.index.rows("work")) {
    const ref = { id: row.id as string, repository: row.repository as string };
    records.set(workKey(ref.repository, ref.id), workView(store, row, ref, children));
  }
  return records;
}

/**
 * The open items `session` has, as `PROJECT:WORK_ID`, and those another session took from it after
 * its last start and still has.
 */
export function sessionWork(
  store: Pick<Store, "index">,
  session: string,
): { items: string[]; lost: { item: string; session: string }[] } {
  const since = Number(store.index.get("sessions", [session])?.seq ?? 0);
  const items: string[] = [];
  const lost: { item: string; session: string }[] = [];
  for (const row of store.index.rows("work")) {
    const item = `${row.repository as string}:${row.id as string}`;
    if (row.finished_at != null) {
      continue;
    }
    if (row.assignee === session) {
      items.push(item);
    } else if (row.taken_from === session && Number(row.taken_seq) > since) {
      lost.push({ item, session: row.assignee as string });
    }
  }
  return { items: items.sort(), lost };
}

export interface WorkWrite {
  readonly record: WorkRecord;
  /** True when the same command was already recorded; nothing was written. */
  readonly duplicate: boolean;
}

function result(store: Store, ref: WorkRef, duplicate: boolean): WorkWrite {
  return { duplicate, record: readWorkRecord(store, ref)! };
}

/**
 * The key of a transition that its state check found new. It holds no sequence number:
 * `store prune` renumbers them and keeps the keys.
 */
function transitionKey(kind: string, ref: WorkRef): string {
  return `${kind}:${ref.repository}:${ref.id}:${randomUUID()}`;
}

/** The item as messages name it. */
const itemKey = ({ id, repository }: WorkRef) => `${repository}:${id}`;

/** The Git author of a transition, recorded with each one that `work sync` shares. */
interface Authored {
  readonly author?: Author | undefined;
}

const authored = ({ author }: Authored) => (author === undefined ? {} : { author });

/** The session a take assigns an item to. */
export interface Taker {
  readonly name: string;
  readonly harness: string;
  readonly conversation: string;
}

/**
 * `work.taken`: assign the item to `session`, displacing `holder`, the assignee the caller checked;
 * another assignee by now is `work-taken`. The first take also records `work.started` with the
 * owner and parent. Taking it again by its assignee is a duplicate; a parent other than the
 * recorded one is `parent-conflict`.
 */
export function takeWork(
  store: Store,
  actor: Actor,
  input: Authored & {
    readonly ref: WorkRef;
    readonly owner: string;
    readonly parent: WorkRef | null;
    readonly session: Taker;
    readonly holder: string | null;
  },
): WorkWrite {
  const ref = checkRef(input.ref);
  const parent = input.parent === null ? null : checkRef(input.parent);
  ensure(
    parent === null || parent.repository !== ref.repository || parent.id !== ref.id,
    "parent-invalid",
  );
  const { session } = input;
  return store.transaction(() => {
    const existing = readWorkRecord(store, ref);
    ensure(existing?.finishedAt == null, "work-finished");
    const recorded = existing?.parent ?? null;
    ensure(
      existing?.startedAt == null ||
        parent === null ||
        (recorded?.repository === parent.repository && recorded.id === parent.id),
      "parent-conflict",
    );
    const holder = existing?.assignee ?? null;
    if (holder?.session === session.name) {
      return { duplicate: true, record: existing! };
    }
    if ((holder?.session ?? null) !== input.holder) {
      throw new ReasonedStoreError("work-taken", "its session changed meanwhile; run it again");
    }
    if (existing?.startedAt == null) {
      store.record({
        actor,
        key: startKey(ref),
        kind: "work.started",
        payload: {
          ...ref,
          ...authored(input),
          // `work sync` does not share it, so an imported start lacks it.
          local: true,
          owner: input.owner,
          parent: parent === null ? null : { id: parent.id, repository: parent.repository },
        },
      });
    }
    closeWorkStarts(store, actor, itemKey(ref));
    store.record({
      actor,
      key: transitionKey("work.taken", ref),
      kind: "work.taken",
      payload: {
        ...ref,
        conversation: session.conversation,
        harness: session.harness,
        session: session.name,
      },
    });
    return result(store, ref, false);
  });
}

/** `work.dropped`: the item's assignee no longer has it. An item nobody has is a duplicate. */
export function dropWork(store: Store, actor: Actor, input: { readonly ref: WorkRef }): WorkWrite {
  const ref = checkRef(input.ref);
  return store.transaction(() => {
    const existing = readWorkRecord(store, ref);
    ensure(existing !== null, "work-unknown");
    if (existing.assignee === null) {
      return { duplicate: true, record: existing };
    }
    closeWorkStarts(store, actor, itemKey(ref));
    store.record({
      actor,
      key: transitionKey("work.dropped", ref),
      kind: "work.dropped",
      payload: { ...ref, session: existing.assignee.session },
    });
    return result(store, ref, false);
  });
}

/** `work.blocked`; the same open block again is a duplicate, a changed one replaces it. */
export function blockWork(
  store: Store,
  actor: Actor,
  input: Authored & {
    readonly ref: WorkRef;
    readonly reason: string;
    readonly owner: string | null;
  },
): WorkWrite {
  const ref = checkRef(input.ref);
  workText(input.reason, MAX_REASON, "reason-invalid");
  return store.transaction(() => {
    const existing = readWorkRecord(store, ref);
    ensure(existing?.finishedAt == null, "work-finished");
    if (existing?.block?.reason === input.reason && existing.block.owner === input.owner) {
      return { duplicate: true, record: existing };
    }
    store.record({
      actor,
      key: transitionKey("work.blocked", ref),
      kind: "work.blocked",
      payload: { ...ref, ...authored(input), blockOwner: input.owner, reason: input.reason },
    });
    return result(store, ref, false);
  });
}

/** `work.unblocked`; an item with no open block is a duplicate. */
export function unblockWork(
  store: Store,
  actor: Actor,
  input: Authored & { readonly ref: WorkRef },
): WorkWrite {
  const ref = checkRef(input.ref);
  return store.transaction(() => {
    const existing = readWorkRecord(store, ref);
    ensure(existing !== null, "work-unknown");
    if (existing.block === null) {
      return { duplicate: true, record: existing };
    }
    store.record({
      actor,
      key: transitionKey("work.unblocked", ref),
      kind: "work.unblocked",
      payload: { ...ref, ...authored(input) },
    });
    return result(store, ref, false);
  });
}

/** `work.reviewed`: each review replaces the one before it. */
export function reviewWork(
  store: Store,
  actor: Actor,
  input: { readonly ref: WorkRef; readonly review: WorkReview },
): WorkWrite {
  const ref = checkRef(input.ref);
  return store.transaction(() => {
    ensure(readWorkRecord(store, ref)?.finishedAt == null, "work-finished");
    store.record({
      actor,
      key: transitionKey("work.reviewed", ref),
      kind: "work.reviewed",
      payload: { ...ref, ...(input.review as unknown as JsonObject) },
    });
    return result(store, ref, false);
  });
}

export interface FinishInput extends Authored {
  readonly ref: WorkRef;
  readonly owner: string;
  /** The released commit of a `done` finish. */
  readonly sha?: string;
  /** The work file status; `done` when omitted. */
  readonly status?: FinishStatus;
  /** The work items that supersede this one; required, and only allowed, for `superseded`. */
  readonly successors?: readonly string[];
  /** Why the operator closes a done item without the review that it needs. */
  readonly unreviewed?: string;
}

/**
 * `work.finished`, once per item; it closes any open block. A `done` finish records
 * `{repository, id, author?, owner, sha?, unreviewed?}`; `superseded` adds `status` and the sorted `successors`, and
 * `cancelled` adds `status`.
 */
export function finishWork(store: Store, actor: Actor, input: FinishInput): WorkWrite {
  const ref = checkRef(input.ref);
  const status = input.status ?? "done";
  ensure((FINISH_STATUSES as readonly string[]).includes(status), "finish-status-invalid");
  const successors = [...new Set(input.successors ?? [])].sort();
  if (status === "superseded") {
    ensure(successors.length > 0, "successor-missing");
  } else {
    ensure(successors.length === 0, "successor-invalid");
  }
  ensure(
    successors.every((id) => WORK_ID.test(id) && id !== ref.id),
    "successor-invalid",
  );
  ensure(input.sha === undefined || (status === "done" && SHA.test(input.sha)), "sha-invalid");
  return store.transaction(() => {
    closeWorkStarts(store, actor, itemKey(ref));
    const appended = store.append({
      actor,
      key: finishKey(ref),
      kind: "work.finished",
      payload: {
        ...ref,
        ...authored(input),
        owner: input.owner,
        ...(input.sha === undefined ? {} : { sha: input.sha }),
        ...(input.unreviewed === undefined
          ? {}
          : { unreviewed: workText(input.unreviewed, MAX_REASON, "reason-invalid") }),
        ...(status === "done" ? {} : { status }),
        ...(status === "superseded" ? { successors } : {}),
      },
    });
    return result(store, ref, appended.duplicate);
  });
}

export interface WorkHistoryEntry {
  readonly seq: number;
  readonly kind: string;
  readonly at: string;
  readonly actor: string | null;
  readonly payload: JsonObject;
}

/** Every work event of one item, in seq order. */
export function workHistory(store: Store, ref: WorkRef): WorkHistoryEntry[] {
  checkRef(ref);
  return store
    .events({ kinds: WORK_KINDS })
    .filter(({ payload }) => payload.repository === ref.repository && payload.id === ref.id)
    .map((event) => ({
      actor: event.actor.address,
      at: event.at,
      kind: event.kind,
      payload: event.payload,
      seq: event.seq,
    }));
}
