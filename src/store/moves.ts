// The store side of a move of projects between workspaces. A journal is append-only, so the store
// that the projects leave ends their open items and the other one records copies of the events that
// opened them. The plan of a move in progress is a private file: from the event that ends the items
// on, a rerun finishes it.
import { join, resolve } from "node:path";

import { ELSEWHERE, RESERVED_ADDRESSES, splitAddress } from "../core/address.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { repositoryTop } from "../core/configuration/workspaceLink.ts";
import { readJsonIfExists } from "../core/files/durable.ts";
import type { SessionRecord } from "../registry/schema.ts";
import type { Store } from "./db.ts";
import { messageRows } from "./messages/messages.ts";
import { OPEN_MESSAGE_STATES } from "./messages/states.ts";
import { MOVE_KIND, movedIds, type MovedList } from "./projections/moves.ts";
import { WORK_KINDS } from "./projections/work.ts";
import {
  type Actor,
  type EventInput,
  type JsonObject,
  ReasonedStoreError,
  reasonLine,
  type StoredEvent,
} from "./types.ts";

/**
 * The open items of the moved projects: their IDs, work as `PROJECT:WORK_ID`, and the events that
 * open them.
 */
type MovedItems = Readonly<Record<MovedList, readonly string[]>> & {
  readonly events: readonly EventInput[];
};

export interface MovePlan extends MovedItems {
  readonly id: string;
  readonly projects: readonly string[];
  /** The absolute roots. */
  readonly from: string;
  readonly to: string;
  readonly sessions: readonly SessionRecord[];
  /** Each project's raw entry for the configuration of `to`. */
  readonly entries: Readonly<Record<string, Record<string, unknown>>>;
  /** The instruction files to copy. */
  readonly copies: readonly { readonly from: string; readonly to: string }[];
  /** The items opened after an interruption: the move itself is already recorded in both stores. */
  readonly followUp: boolean;
}

const moveKey = ({ id }: Pick<MovePlan, "id">) => `${MOVE_KIND}:${id}`;

export const moveFile = (layout: Pick<Layout, "varDir">) =>
  join(layout.varDir, "project-move.json");

export function hasMove(store: Store, plan: MovePlan): boolean {
  return store.event(moveKey(plan)) !== undefined;
}

/** The interrupted move out of `layout`. A plan whose move the store never recorded is none. */
export function pendingMove(layout: Layout, store: Store): MovePlan | undefined {
  const plan = readJsonIfExists(moveFile(layout)) as MovePlan | undefined;
  return plan !== undefined && (plan.followUp || hasMove(store, plan)) ? plan : undefined;
}

export function movePending({ entries, to }: MovePlan): ReasonedStoreError {
  const paths = new Set(
    Object.values(entries).map(({ path }) => {
      const folder = resolve(to, path as string);
      return repositoryTop(folder) ?? folder;
    }),
  );
  return new ReasonedStoreError(
    "move-pending",
    reasonLine(`finish it first in ${to}: project add ${[...paths].join(" ")} --move`),
  );
}

/** The roots that projects moved from into this store. */
export function arrivalRoots(store: Store): string[] {
  const roots = store.events({ kinds: [MOVE_KIND] }).map(({ payload }) => payload.from);
  return [...new Set(roots)].filter((root) => typeof root === "string");
}

/** Refuse while a move out of `layout` is interrupted. */
export function refusePendingMove(layout: Layout, store: Store): void {
  const plan = pendingMove(layout, store);
  if (plan !== undefined) {
    throw movePending(plan);
  }
}

/**
 * The open items of `projects`, whose events the move `id` out of the root `from` copies to
 * `target`.
 */
export function openMovedItems(
  store: Store,
  target: Store,
  { from, id, projects }: Pick<MovePlan, "projects" | "from" | "id">,
  sessions: readonly SessionRecord[],
): MovedItems {
  const moves = (address: unknown) => projects.includes(splitAddress(address as string).project);
  const copies: { readonly event: EventInput; readonly seq: number }[] = [];
  const copy = (
    { actor, at, key, kind, payload, seq }: StoredEvent,
    change: Partial<EventInput> = {},
  ) => {
    const event = { actor, at, key, kind, payload, ...change };
    // An item that comes back finds the key of its first event in use.
    const used = target.event(event.key) !== undefined;
    copies.push({ event: used ? { ...event, key: `${event.key}:${id}` } : event, seq });
  };

  /** A sender that stays reads as a role of the other workspace `from`. */
  const sender = ({ payload }: StoredEvent): Partial<EventInput> => {
    const address = payload.from as string;
    if (RESERVED_ADDRESSES.includes(address) || moves(address)) {
      return {};
    }
    const { bySession, ...rest } = payload;
    const session = bySession === undefined ? {} : { fromSession: bySession };
    return {
      actor: { address: ELSEWHERE, conversation: null },
      payload: { ...rest, from: ELSEWHERE, fromAddress: address, fromRoot: from, ...session },
    };
  };

  const messages = messageRows(store, null, OPEN_MESSAGE_STATES).filter((row) =>
    moves(row.to_address),
  );
  for (const row of messages) {
    const sent = store.eventAt(Number(row.sent_seq))!;
    copy(sent, sender(sent));
    if (row.taken_by !== null) {
      const taken = store.eventAt(Number(row.taken_seq))!;
      copy(taken, {
        key: `${taken.key}:${row.id}`,
        payload: { ...taken.payload, messages: [row.id!] },
      });
    }
  }

  const questions = store.index
    .rows("questions")
    .filter(({ address, state }) => state === "pending" && moves(address));
  for (const row of questions) {
    const opened = store.eventAt(Number(row.opened_seq))!;
    copy(opened, { payload: { ...opened.payload, session: row.session ?? null } });
  }

  // An item can be blocked or reviewed before its first take, which starts it.
  const work = store.index
    .rows("work")
    .filter(
      ({ block, finished_at, repository, review, started_at }) =>
        projects.includes(repository as string) &&
        finished_at === null &&
        (started_at !== null || block !== null || review !== null),
    );
  for (const row of work) {
    const events = store
      .events({ kinds: WORK_KINDS })
      .filter(({ payload }) => payload.repository === row.repository && payload.id === row.id);
    const kinds = [
      ...(row.started_at === null ? [] : ["work.started"]),
      ...(sessions.some(({ name }) => name === row.assignee) ? ["work.taken"] : []),
      ...(row.review === null ? [] : ["work.reviewed"]),
      ...(row.block === null ? [] : ["work.blocked"]),
    ];
    for (const kind of kinds) {
      copy(events.findLast((event) => event.kind === kind)!);
    }
  }

  return {
    events: copies.sort((a, b) => a.seq - b.seq).map(({ event }) => event),
    messages: messages.map((row) => row.id as string),
    questions: questions.map((row) => row.id as string),
    work: work.map((row) => `${row.repository}:${row.id}`),
  };
}

/** The first item whose ID `store` already has, unless the item left it in an earlier move. */
export function takenItem(store: Store, items: MovedItems): string | undefined {
  const left = store
    .events({ kinds: [MOVE_KIND] })
    .filter(({ payload }) => typeof payload.to === "string");
  const taken = (list: MovedList, key: (id: string) => string[]) =>
    items[list].find(
      (id) =>
        store.index.get(list, key(id)) !== undefined &&
        !left.some((event) => movedIds(event, list).includes(id)),
    );
  const message = taken("messages", (id) => [id]);
  const question = taken("questions", (id) => [id]);
  const work = taken("work", (id) => id.split(":"));
  return (
    (message && `message ${message}`) ??
    (question && `question ${question}`) ??
    (work && `work item ${work}`)
  );
}

function movePayload(plan: MovePlan): JsonObject {
  const { messages, projects, questions, work } = plan;
  // Objects with `project`, which a later rename maps.
  return { messages, projects: projects.map((project) => ({ project })), questions, work };
}

/** End the items and sessions of the moved projects in the store they leave, once per move. */
export function departProjects(store: Store, actor: Actor, plan: MovePlan): void {
  store.transaction(() => {
    if (hasMove(store, plan)) {
      return;
    }
    const payload = { ...movePayload(plan), to: plan.to };
    store.record({ actor, key: moveKey(plan), kind: MOVE_KIND, payload });
    for (const { address, name } of plan.sessions) {
      store.record({
        actor,
        key: `session.left:${name}:${plan.id}`,
        kind: "session.left",
        payload: { address, lead: null, session: name },
      });
    }
  });
}

/** Open the items in the store the projects join, once per move. */
export function arriveProjects(store: Store, actor: Actor, plan: MovePlan): void {
  store.transaction(() => {
    if (hasMove(store, plan)) {
      return;
    }
    const payload = { ...movePayload(plan), from: plan.from };
    store.record({ actor, key: moveKey(plan), kind: MOVE_KIND, payload });
    for (const event of plan.events) {
      store.record(event);
    }
  });
}
