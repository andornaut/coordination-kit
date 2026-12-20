// Sessions and harness handoffs over the store. `session.started` records a role's startup or
// resume. A handoff record carries a scope of roles from one harness to the other: it opens
// `preparing`, each role's target session joins and is recorded as its target, each role is marked
// ready from its source harness, by its own source session or by another caller recovering it
// (which sets a role-scope hold so wakes are withheld while it sits idle), `send` moves it to `sent`
// once every role is ready, and `complete` or `cancel` closes it, releasing the handoff holds.
import { sha256Hex } from "../../core/ids.ts";
import type { Harness } from "../../registry/schema.ts";
import type { Store } from "../db.ts";
import { type HoldView, listHolds } from "../decisions/questions.ts";
import type { ProjectionRow } from "../projectionIndex.ts";
import { handoffHoldId } from "../projections/handoffs.ts";
import { type Actor, ensure, type StoredEvent } from "../types.ts";

export type HandoffState = "preparing" | "sent" | "completed" | "cancelled";
const OPEN_HANDOFF_STATES: readonly HandoffState[] = ["preparing", "sent"];

/** Each closing or advancing state, from the states it requires. */
export const HANDOFF_TRANSITIONS = {
  cancelled: OPEN_HANDOFF_STATES,
  completed: ["sent"],
  sent: ["preparing"],
} as const satisfies Readonly<Record<string, readonly HandoffState[]>>;

export type HandoffMove = keyof typeof HANDOFF_TRANSITIONS;

const HANDOFF_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface HandoffRoleView {
  readonly role: string;
  readonly from: Harness;
  readonly readyAt: string | null;
  /** The role-scope hold `handoff ready` sets. */
  readonly hold: string;
  /** The target conversation a target join recorded during this handoff, else null. */
  readonly target: string | null;
}

export interface HandoffView {
  readonly id: string;
  readonly scope: readonly string[];
  readonly from: Harness;
  readonly to: Harness;
  readonly state: HandoffState;
  readonly openedAt: string;
  readonly updatedAt: string;
  readonly roles: readonly HandoffRoleView[];
}

export interface HandoffResult {
  readonly handoff: HandoffView;
  readonly duplicate: boolean;
}

export function recordSession(
  store: Store,
  actor: Actor & { readonly role: string; readonly nativeId: string },
  input: {
    readonly key: string;
    readonly harness: Harness;
    readonly version: string;
    /** The conversation this session's binding replaced, after /clear or `role join --replace`. */
    readonly replaced?: string;
  },
): StoredEvent {
  return store.append({
    actor,
    key: `session.started:${input.key}`,
    kind: "session.started",
    payload: {
      harness: input.harness,
      nativeId: actor.nativeId,
      ...(input.replaced === undefined ? {} : { replaced: input.replaced }),
      role: actor.role,
      version: input.version,
    },
  }).event;
}

function view(store: Store, row: ProjectionRow): HandoffView {
  const id = row.id as string;
  const roles = store.index
    .rows("handoff_roles")
    .filter((item) => item.handoff === id)
    .sort((a, b) =>
      String(a.role) < String(b.role) ? -1 : String(a.role) > String(b.role) ? 1 : 0,
    )
    .map((item) => ({
      from: item.from_harness as Harness,
      hold: handoffHoldId(id, item.role as string),
      readyAt: (item.ready_at as string | null) ?? null,
      role: item.role as string,
      target: (item.target as string | null) ?? null,
    }));
  return {
    from: row.from_harness as Harness,
    id,
    openedAt: row.opened_at as string,
    roles,
    scope: JSON.parse(row.scope as string) as string[],
    state: row.state as HandoffState,
    to: row.to_harness as Harness,
    updatedAt: row.updated_at as string,
  };
}

export function readHandoff(store: Store, id: string): HandoffView | null {
  const row = store.index.get("handoffs", [id]);
  return row === undefined ? null : view(store, row);
}

/** The latest handoff by opening order, or null. */
export function latestHandoff(store: Store): HandoffView | null {
  const row = store.index
    .rows("handoffs")
    .toSorted((a, b) => Number(b.opened_seq) - Number(a.opened_seq))[0];
  return row === undefined ? null : view(store, row);
}

/** The open handoffs whose scope includes `role`, in opening order. */
export function openHandoffsFor(store: Store, role: string): HandoffView[] {
  return store.index
    .rows("handoffs")
    .filter(
      (row) =>
        OPEN_HANDOFF_STATES.includes(row.state as HandoffState) &&
        store.index.get("handoff_roles", [row.id as string, role]) !== undefined,
    )
    .sort((a, b) => Number(a.opened_seq) - Number(b.opened_seq))
    .map((row) => view(store, row));
}

/**
 * Record `nativeId` as `role`'s target in its open handoff `handoff`. The same conversation again
 * is a duplicate; another conversation in a taken slot is `handoff-target-bound` unless `replace`,
 * which records the conversation it replaces.
 */
export function recordHandoffTarget(
  store: Store,
  actor: Actor,
  input: {
    readonly handoff: HandoffView;
    readonly role: string;
    readonly nativeId: string;
    readonly replace: boolean;
  },
): { readonly duplicate: boolean; readonly replaced: string | null } {
  const { handoff, nativeId, role } = input;
  const { target } = handoff.roles.find((item) => item.role === role)!;
  if (target === nativeId) {
    return { duplicate: true, replaced: null };
  }
  ensure(target === null || input.replace, "handoff-target-bound");
  const prior = store
    .events({ kinds: ["handoff.target"] })
    .findLast((event) => event.payload.id === handoff.id && event.payload.role === role);
  store.append({
    actor,
    key: `handoff.target:${handoff.id}:${nativeId}:${prior === undefined ? "first" : sha256Hex(prior.key)}:${role}`,
    kind: "handoff.target",
    payload: {
      harness: handoff.to,
      id: handoff.id,
      nativeId,
      ...(target === null ? {} : { replaced: target }),
      role,
    },
  });
  return { duplicate: false, replaced: target };
}

/** The handoff holds of a record, active and released. */
export function handoffHolds(store: Store, handoff: HandoffView): HoldView[] {
  const ids = new Set(handoff.roles.map((item) => item.hold));
  return listHolds(store).filter((hold) => ids.has(hold.id));
}

/** The next `ho-<n>`, numbered past every stored `ho-<n>` handoff. */
function nextId(store: Store): string {
  const rows = store.index.rows("handoffs");
  const highest = rows
    .map((row) => /^ho-([1-9][0-9]{0,8})$/.exec(row.id as string)?.[1])
    .reduce((top, n) => Math.max(top, n === undefined ? 0 : Number(n)), 0);
  return `ho-${highest + 1}`;
}

/**
 * Open a handoff `ho-<n>` for `roles`, each moving from its current harness to `to`. An open
 * handoff that covers any of the roles is `handoff-conflict`.
 */
export function openHandoff(
  store: Store,
  actor: Actor,
  input: {
    readonly to: Harness;
    readonly roles: readonly { readonly role: string; readonly from: Harness }[];
  },
): HandoffResult {
  ensure(input.roles.length > 0, "empty-scope");
  ensure(
    input.roles.every((item) => item.from !== input.to),
    "already-on-target",
  );
  const roles = [...input.roles].sort((a, b) => a.role.localeCompare(b.role));
  return store.transaction(() => {
    ensure(
      roles.every((item) => openHandoffsFor(store, item.role).length === 0),
      "handoff-conflict",
    );
    const id = nextId(store);
    store.append({
      actor,
      key: `handoff.opened:${id}`,
      kind: "handoff.opened",
      payload: {
        from: roles[0]!.from,
        id,
        roles: roles.map((item) => ({ from: item.from, role: item.role })),
        to: input.to,
      },
    });
    return { duplicate: false, handoff: readHandoff(store, id)! };
  });
}

/** The handoff `id`, which must exist. */
export function requireHandoff(store: Store, id: string): HandoffView {
  ensure(HANDOFF_ID.test(id), "invalid-id");
  const handoff = readHandoff(store, id);
  ensure(handoff !== null, "handoff-missing");
  return handoff;
}

/**
 * Mark `role` ready from its source harness while its open handoff is preparing, and set its
 * role-scope hold. The actor is the caller: the role's own source session, or another session, the
 * operator or the role's target recovering a handoff whose source session has ended. `harness` is
 * the source side's harness: the calling session's own for a session marking its own role, so a
 * target is `not-source`. A repeat is a no-op.
 */
export function readyHandoff(
  store: Store,
  actor: Actor,
  input: { readonly role: string; readonly harness: Harness },
): HandoffResult {
  const { role } = input;
  return store.transaction(() => {
    const [handoff] = openHandoffsFor(store, role);
    ensure(handoff !== undefined, "not-in-handoff");
    const entry = handoff.roles.find((item) => item.role === role)!;
    ensure(input.harness === entry.from, "not-source");
    if (entry.readyAt !== null) {
      return { duplicate: true, handoff };
    }
    ensure(handoff.state === "preparing", "handoff-not-preparing");
    store.append({
      actor,
      key: `handoff.ready:${handoff.id}:${role}`,
      kind: "handoff.ready",
      payload: { hold: entry.hold, id: handoff.id, role },
    });
    store.append({
      actor,
      key: `hold.set:${entry.hold}`,
      kind: "hold.set",
      payload: {
        handoff: handoff.id,
        id: entry.hold,
        reason: `handoff ${handoff.id} to ${handoff.to}`,
        role,
        scope: "role",
      },
    });
    return { duplicate: false, handoff: readHandoff(store, handoff.id)! };
  });
}

function releaseHandoffHold(store: Store, actor: Actor, handoff: string, hold: string): boolean {
  const row = store.index.get("holds", [hold]);
  if (row?.state !== "active") {
    return false;
  }
  store.append({
    actor,
    key: `hold.released:${hold}`,
    kind: "hold.released",
    payload: { handoff, id: hold },
  });
  return true;
}

/**
 * Move a handoff to `state` along `HANDOFF_TRANSITIONS`. `sent` requires every role ready
 * (`handoff-not-ready`); `completed` and `cancelled` release the handoff holds still active.
 * Repeating the current state is a no-op; any other order is `invalid-transition`. Returns the
 * roles whose hold was released.
 */
export function moveHandoff(
  store: Store,
  actor: Actor,
  id: string,
  state: HandoffMove,
): HandoffResult & { readonly released: readonly string[] } {
  return store.transaction(() => {
    const handoff = requireHandoff(store, id);
    if (handoff.state === state) {
      return { duplicate: true, handoff, released: [] };
    }
    ensure(
      (HANDOFF_TRANSITIONS[state] as readonly HandoffState[]).includes(handoff.state),
      "invalid-transition",
    );
    if (state === "sent") {
      ensure(
        handoff.roles.every((item) => item.readyAt !== null),
        "handoff-not-ready",
      );
    }
    store.append({
      actor,
      key: `handoff.state:${id}:${state}`,
      kind: "handoff.state",
      payload: { from: handoff.state, id, state },
    });
    const released =
      state === "sent"
        ? []
        : handoff.roles
            .filter((item) => releaseHandoffHold(store, actor, id, item.hold))
            .map((item) => item.role);
    return { duplicate: false, handoff: readHandoff(store, id)!, released };
  });
}
