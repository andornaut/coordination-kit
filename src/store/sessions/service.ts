// `join` binds the calling session to a role and records its session start; handoffs move roles
// between harnesses. Identity comes only from the session binding: `join` and `handoff ready`
// without an address need a session, while `handoff open|send|complete|cancel` and
// `handoff ready ADDRESS` attribute a plain shell to the operator. `handoff show` takes no caller.
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import {
  AddressError,
  parseAddress,
  resolveRecipient,
  resolveTargetList,
} from "../../core/address.ts";
import { type GitRunner, outsideRepository, systemGit } from "../../core/git.ts";
import { CONVERSATION_ID_PATTERN } from "../../core/validate.ts";
import { claudeProjectsDir, clearPredecessor } from "../../registry/claudeLineage.ts";
import { resolveConversation, resolveHarness } from "../../registry/resolve.ts";
import type { Harness, Registry, RegistryDraft } from "../../registry/schema.ts";
import { applyHarness, switchHarness } from "../../registry/selection.ts";
import { createRegistry, RevisionConflict, updateRegistry } from "../../registry/store.ts";
import { refusing } from "../addresses.ts";
import { optionalRegistry, registry, type StoreServiceContext, withStore } from "../context.ts";
import type { Store } from "../db.ts";
import {
  holdsRole,
  type HoldView,
  listQuestions,
  type QuestionView,
} from "../decisions/questions.ts";
import { wakeOwner } from "../decisions/questionService.ts";
import type { WakeStatus } from "../messages/wake.ts";
import { type Actor, ReasonedStoreError, StoreError } from "../types.ts";
import {
  HANDOFF_TRANSITIONS,
  handoffHolds,
  type HandoffMove,
  type HandoffResult,
  type HandoffState,
  type HandoffView,
  latestHandoff,
  moveHandoff,
  openHandoff,
  openHandoffsFor,
  readHandoff,
  readyHandoff,
  recordSession,
  requireHandoff,
} from "./handoffs.ts";
import { identifyCaller, identifySession, type SessionActor, sessionOf } from "./identity.ts";

/** The orientation `join` prints once the session has started. */
export interface SessionOutput {
  readonly schema: 1;
  readonly role: string;
  readonly harness: Harness;
  readonly conversation: string;
  /** True when this join wrote the binding: a first bind, or a rebind after /clear or --replace. */
  readonly bound: boolean;
  readonly registry: {
    readonly revision: number;
    readonly phase: string | null;
    readonly ownership: string;
  };
  readonly checkpoint: string;
  readonly instructions?: string;
  readonly counts: { readonly questions: number; readonly holds: number; readonly inbox: number };
  readonly questionRecovery?: {
    readonly pending: readonly QuestionView[];
    readonly unread: number;
  };
  readonly handoffs: readonly {
    readonly id: string;
    readonly state: HandoffState;
    readonly to: Harness;
    readonly readyAt: string | null;
  }[];
  readonly session: {
    readonly seq: number;
    readonly at: string;
    readonly version: string;
    readonly cwd: string;
  };
  /** Present only when this join rebound the role after a Claude /clear. */
  readonly rotation?: { readonly from: string; readonly revision: number };
  /** Present only when this join took the role over with --replace. */
  readonly replaced?: { readonly from: string; readonly revision: number };
}

/**
 * What `join` prints for a session on a handoff's target harness: the conversation is registered
 * for the role, which stays on its source harness until `handoff complete`. No session starts.
 */
export interface HandoffTargetOutput {
  readonly schema: 1;
  readonly role: string;
  readonly harness: Harness;
  readonly conversation: string;
  readonly bound: boolean;
  readonly registry: { readonly revision: number };
  readonly handoff: { readonly id: string; readonly state: HandoffState };
}

export type JoinOutput = SessionOutput | HandoffTargetOutput;

type Session = NonNullable<ReturnType<typeof sessionOf>>;

/** Point a role bound to another conversation on the session's harness at `join --replace`. */
function roleBound(): never {
  throw new ReasonedStoreError("role-bound", "take it over with join --replace");
}

/** Point a role bound on the other harness at the handoff that moves it. */
function roleElsewhere(code: string): never {
  throw new ReasonedStoreError(code, "move it with handoff open");
}

/** A rebind of a role in an open handoff. */
function inHandoff(): never {
  throw new StoreError("role-in-handoff");
}

function held(record: { readonly phase?: string } | undefined): void {
  if (record?.phase === "held" || record?.phase === "source-held") {
    throw new ReasonedStoreError("session-held", `phase ${record.phase}`);
  }
}

/**
 * The one configured role an address names; see `resolveRecipient`. `APP` alone of an app with
 * several roles is `role-ambiguous`; an unknown app or role is `role-unconfigured`. `handoff ready`
 * has no `--default-role`, so its reason omits the option.
 */
function configuredRole(
  context: StoreServiceContext,
  address: string,
  options: { readonly defaultRole?: boolean; readonly join?: boolean } = {},
): string {
  try {
    return refusing("role-unconfigured", () =>
      resolveRecipient(context.layout.config.apps, address, {
        defaultRole: options.defaultRole === true,
      }),
    );
  } catch (error) {
    if (error instanceof ReasonedStoreError && error.code === "role-ambiguous" && !options.join) {
      throw new ReasonedStoreError(
        "role-ambiguous",
        `address one role as ${parseAddress(address).app}/ROLE`,
      );
    }
    throw error;
  }
}

/** Write the registry, refusing `registry-conflict` when it changed since `roles` was read. */
function writeRegistry(
  context: StoreServiceContext,
  roles: Registry,
  mutate: (draft: RegistryDraft) => void,
): Registry {
  try {
    return updateRegistry(context.clock, context.layout, roles.revision, mutate);
  } catch (error) {
    if (error instanceof RevisionConflict) {
      throw new StoreError("registry-conflict");
    }
    throw error;
  }
}

/** The role the calling session is bound to, or null when it is bound to none. */
function sessionRole(roles: Registry, env: NodeJS.ProcessEnv): string | null {
  try {
    return identifyCaller(roles, env).role;
  } catch (error) {
    if (error instanceof StoreError && error.code === "caller-unbound") {
      return null;
    }
    throw error;
  }
}

/** The Claude role whose current binding the session was cleared from, or null without proof. */
function clearedFrom(context: StoreServiceContext, roles: Registry, session: Session) {
  const projects = claudeProjectsDir(context.env);
  if (session.harness !== "claude" || projects === null) {
    return null;
  }
  const from = clearPredecessor(projects, session.nativeId);
  if (from === null) {
    return null;
  }
  const matches = Object.keys(roles.roles).filter(
    (role) => resolveHarness(roles, role) === "claude" && resolveConversation(roles, role) === from,
  );
  return matches.length === 1 ? { from, role: matches[0]! } : null;
}

/**
 * Rebind `role`, bound on the session's harness to another conversation, to the session: after a
 * Claude /clear the transcript proves, or with `join --replace`. The role must not be held
 * (`session-held`) or in an open handoff (`refuse`).
 */
async function rebind(
  context: StoreServiceContext,
  roles: Registry,
  session: Session,
  role: string,
  refuse: () => never,
): Promise<{ readonly from: string; readonly next: Registry }> {
  held(roles.roles[role]);
  const open = await withStore(context, (store) => openHandoffsFor(store, role).length, {
    createMissing: false,
  });
  if (open > 0) {
    refuse();
  }
  const from = resolveConversation(roles, role)!;
  const next = writeRegistry(context, roles, (draft) => {
    draft.roles[role]!.conversations[session.harness] = session.nativeId;
  });
  return { from, next };
}

/**
 * A checkout's root and common Git directory, real paths; null outside a Git checkout. Any other
 * Git failure propagates.
 */
function checkoutOf(git: GitRunner, directory: string) {
  try {
    const [top, common] = git(directory, [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-common-dir",
    ])
      .trimEnd()
      .split("\n");
    return { common: realpathSync(common!), top: realpathSync(top!) };
  } catch (error) {
    if (outsideRepository(error)) {
      return null;
    }
    throw error;
  }
}

/**
 * The worktree a new role record gets: the app's directory in the session's checkout when `cwd` is
 * in a linked worktree of the app's repository, else the app path. The app's path below its own
 * checkout root carries over, so a monorepo app at `ada` joined from `.worktrees/tech` records
 * `.worktrees/tech/ada`. Relative to the root, like every registry worktree.
 */
function sessionWorktree(git: GitRunner, root: string, appPath: string, cwd: string): string {
  const appDirectory = resolve(root, appPath);
  if (!existsSync(appDirectory) || !existsSync(cwd)) {
    return appPath;
  }
  const app = checkoutOf(git, appDirectory);
  const session = checkoutOf(git, cwd);
  if (
    app === null ||
    session === null ||
    app.common !== session.common ||
    app.top === session.top
  ) {
    return appPath;
  }
  const directory = join(session.top, relative(app.top, realpathSync(appDirectory)));
  return existsSync(directory) ? relative(realpathSync(root), directory) || "." : appPath;
}

/**
 * Bind a role with no conversation on its effective harness to the session, making the session's
 * harness the role's harness. A new role record works in the session's linked worktree of its app
 * (see `sessionWorktree`), else in its app's directory; an existing record keeps its worktree.
 * Without a registry, this writes the first one, with the session's harness as the default.
 */
function firstBind(
  context: StoreServiceContext,
  roles: Registry | undefined,
  session: Session,
  role: string,
  cwd: string,
): Registry {
  const app = context.layout.config.apps[role.split("/")[0]!]!;
  const worktree =
    roles?.roles[role] === undefined
      ? sessionWorktree(systemGit(context.env), context.layout.root, app.path, cwd)
      : app.path;
  const bind = (draft: RegistryDraft) => {
    draft.roles[role] ??= { conversations: {}, ownership: "active", worktree };
    draft.roles[role].conversations[session.harness] = session.nativeId;
    applyHarness(draft, [role], session.harness);
  };
  if (roles !== undefined) {
    return writeRegistry(context, roles, bind);
  }
  const draft = {
    harness: session.harness,
    host: { nativeProjectId: Object.keys(context.layout.config.apps)[0]!, root: "." },
    operations: {},
    roles: {},
    schema: 1,
    transfers: [],
  } as unknown as RegistryDraft;
  bind(draft);
  return createRegistry(context.clock, context.layout, draft);
}

/** A conversation holds at most one role: refuse a session registered for another role. */
function registeredElsewhere(roles: Registry | undefined, role: string, nativeId: string): void {
  const other = Object.entries(roles?.roles ?? {}).some(
    ([key, record]) => key !== role && Object.values(record.conversations).includes(nativeId),
  );
  if (other) {
    throw new StoreError("caller-bound");
  }
}

/**
 * Bind the calling session to the role `address` names and record its session start, or resume
 * the session's existing binding without an address. A plain shell is `session-required`.
 *
 * - A role with no conversation on its effective harness is bound to the session, which also
 *   makes the session's harness the role's harness (`bound`).
 * - A role bound to another conversation is `role-bound`, unless a Claude /clear transcript
 *   proves the session succeeds that binding (rebound, with `rotation`), `replace` takes it over
 *   on the same harness (rebound, with `replaced`), or an open handoff moves the role to the
 *   session's harness: then the session is registered as the target conversation and no session
 *   starts until `handoff complete`. `replace` for a role on the other harness is
 *   `replace-other-harness`; a rebind of a role in an open handoff is `role-in-handoff`.
 * - A session already bound to another role is `caller-bound`.
 * - Without an address, an unbound session is `caller-unbound` unless the /clear proof applies.
 */
export async function storeJoin(
  context: StoreServiceContext,
  request: {
    readonly address?: string;
    /** Resolve `APP` to the app's default role. */
    readonly defaultRole?: boolean;
    readonly replace?: boolean;
    readonly version: string;
    readonly cwd: string;
  },
): Promise<JoinOutput> {
  const session = sessionOf(context.env);
  if (session === null) {
    throw new StoreError("session-required");
  }
  if (!CONVERSATION_ID_PATTERN.test(session.nativeId)) {
    throw new StoreError("invalid-native-id");
  }
  const target =
    request.address === undefined
      ? null
      : configuredRole(context, request.address, {
          defaultRole: request.defaultRole === true,
          join: true,
        });
  const roles = optionalRegistry(context);
  const current = roles === undefined ? null : sessionRole(roles, context.env);
  if (current !== null) {
    if (target !== null && target !== current) {
      throw new StoreError("caller-bound");
    }
    return startSession(context, roles!, current, request, {});
  }
  const unbound = (): never => {
    throw new StoreError("caller-unbound");
  };
  if (target === null) {
    const cleared = roles === undefined ? null : clearedFrom(context, roles, session);
    if (cleared === null) {
      unbound();
    }
    const { from, next } = await rebind(context, roles!, session, cleared!.role, unbound);
    return startSession(context, next, cleared!.role, request, {
      rotation: { from, revision: next.revision },
    });
  }
  registeredElsewhere(roles, target, session.nativeId);
  const record = roles?.roles[target];
  if (record === undefined || resolveConversation(roles!, target) === null) {
    held(record);
    const next = firstBind(context, roles, session, target, request.cwd);
    return startSession(context, next, target, request, { bound: true });
  }
  const sameHarness = resolveHarness(roles!, target) === session.harness;
  if (request.replace === true) {
    if (!sameHarness) {
      roleElsewhere("replace-other-harness");
    }
    const { from, next } = await rebind(context, roles!, session, target, inHandoff);
    return startSession(context, next, target, request, {
      replaced: { from, revision: next.revision },
    });
  }
  if (sameHarness) {
    const cleared = clearedFrom(context, roles!, session);
    if (cleared?.role !== target) {
      roleBound();
    }
    const { from, next } = await rebind(context, roles!, session, target, inHandoff);
    return startSession(context, next, target, request, {
      rotation: { from, revision: next.revision },
    });
  }
  return joinHandoffTarget(context, roles!, session, target);
}

/** Register the session as `role`'s conversation on the target harness of its open handoff. */
async function joinHandoffTarget(
  context: StoreServiceContext,
  roles: Registry,
  session: Session,
  role: string,
): Promise<HandoffTargetOutput> {
  const handoff = await withStore(
    context,
    (store) => openHandoffsFor(store, role).find((item) => item.to === session.harness),
    { createMissing: false },
  );
  if (handoff === undefined) {
    roleElsewhere("role-bound");
  }
  const bound = roles.roles[role]!.conversations[session.harness] !== session.nativeId;
  const next = bound
    ? writeRegistry(context, roles, (draft) => {
        draft.roles[role]!.conversations[session.harness] = session.nativeId;
      })
    : roles;
  return {
    bound,
    conversation: session.nativeId,
    handoff: { id: handoff.id, state: handoff.state },
    harness: session.harness,
    registry: { revision: next.revision },
    role,
    schema: 1,
  };
}

/**
 * Record a `session.started` event for `role`, naming the conversation a rebind replaced, and
 * print its orientation: binding, registry phase and ownership, checkpoint path, counts of pending
 * questions, active holds that cover it and open inbox messages, and its open handoffs. A held
 * role is refused.
 */
function startSession(
  context: StoreServiceContext,
  roles: Registry,
  role: string,
  request: { readonly version: string; readonly cwd: string },
  change: {
    readonly bound?: boolean;
    readonly rotation?: SessionOutput["rotation"];
    readonly replaced?: SessionOutput["replaced"];
  },
): Promise<SessionOutput> {
  const record = roles.roles[role]!;
  held(record);
  const actor: SessionActor = { nativeId: resolveConversation(roles, role)!, role };
  const harness = resolveHarness(roles, role);
  return withStore(context, (store) => {
    const previous = (change.rotation ?? change.replaced)?.from;
    const event = recordSession(store, actor, {
      harness,
      key: randomUUID(),
      ...(previous === undefined ? {} : { replaced: previous }),
      version: request.version,
    });
    const inbox = store.index
      .rows("messages")
      .filter(
        (message) =>
          message.to_role === role && (message.state === "sent" || message.state === "delivered"),
      );
    const pending =
      harness === "codex"
        ? listQuestions(store, { role, states: ["pending"] }).filter(
            (question) => question.codex !== undefined,
          )
        : [];
    const checkpoint = join(context.layout.handoffsDir, role, "current.md");
    return {
      bound:
        change.bound === true || change.rotation !== undefined || change.replaced !== undefined,
      checkpoint: relative(context.layout.root, checkpoint),
      conversation: actor.nativeId,
      counts: {
        holds: store.index
          .rows("holds")
          .filter((hold) => hold.state === "active" && holdsRole(hold, role)).length,
        inbox: inbox.length,
        questions: store.index
          .rows("questions")
          .filter((question) => question.role === role && question.state === "pending").length,
      },
      handoffs: openHandoffsFor(store, role).map((handoff) => ({
        id: handoff.id,
        readyAt: handoff.roles.find((item) => item.role === role)!.readyAt,
        state: handoff.state,
        to: handoff.to,
      })),
      harness,
      ...(pending.length === 0
        ? {}
        : {
            questionRecovery: {
              pending,
              unread: inbox.filter((message) => message.state === "sent").length,
            },
          }),
      registry: {
        ownership: record.ownership,
        phase: record.phase ?? null,
        revision: roles.revision,
      },
      role,
      ...(change.rotation === undefined ? {} : { rotation: change.rotation }),
      ...(change.replaced === undefined ? {} : { replaced: change.replaced }),
      schema: 1 as const,
      session: { at: event.at, cwd: request.cwd, seq: event.seq, version: request.version },
    };
  });
}

export interface HandoffOutput extends HandoffResult {
  readonly schema: 1;
}

/**
 * The registered roles a handoff scope names: each `APP` address every configured role of the
 * app, each `APP/ROLE` that role. An unknown or unregistered role is `role-unregistered`.
 */
function scopeRoles(context: StoreServiceContext, roles: Registry, addresses: readonly string[]) {
  let names: string[];
  try {
    names = resolveTargetList(context.layout.config.apps, addresses);
  } catch (error) {
    if (error instanceof AddressError && error.kind === "unknown") {
      throw new StoreError("role-unregistered");
    }
    throw error;
  }
  if (!names.every((role) => Object.hasOwn(roles.roles, role))) {
    throw new StoreError("role-unregistered");
  }
  return names;
}

/**
 * Open a handoff to `to` for the roles the addresses name (`APP` for every role of an app), or
 * without addresses for every registered role not yet on `to`.
 */
export async function storeHandoffOpen(
  context: StoreServiceContext,
  request: { readonly addresses: readonly string[]; readonly to: Harness },
): Promise<HandoffOutput> {
  const roles = registry(context);
  const actor = identifyCaller(roles, context.env);
  const names =
    request.addresses.length === 0
      ? Object.keys(roles.roles).filter((role) => resolveHarness(roles, role) !== request.to)
      : scopeRoles(context, roles, request.addresses);
  return withStore(context, (store) => ({
    ...openHandoff(store, actor, {
      roles: names.map((role) => ({ from: resolveHarness(roles, role), role })),
      to: request.to,
    }),
    schema: 1 as const,
  }));
}

/**
 * Mark a role ready from its source harness and set its handoff hold. Without an address, the
 * calling session marks its own role and a plain shell is `session-required`. With an address,
 * another session or the operator recovers a role whose source session has ended; the role must
 * be in an open handoff (`not-in-handoff`) and still on its source harness (`not-source`).
 */
export async function storeHandoffReady(
  context: StoreServiceContext,
  request: { readonly address?: string },
): Promise<HandoffOutput> {
  const roles = registry(context);
  let actor: Actor;
  let role: string;
  if (request.address === undefined) {
    actor = identifySession(roles, context.env);
    role = actor.role!;
  } else {
    actor = identifyCaller(roles, context.env);
    role = configuredRole(context, request.address);
    if (!Object.hasOwn(roles.roles, role)) {
      throw new StoreError("role-unregistered");
    }
  }
  return withStore(context, (store) => ({
    ...readyHandoff(store, actor, { harness: resolveHarness(roles, role), role }),
    schema: 1 as const,
  }));
}

export interface HandoffMoveOutput extends HandoffOutput {
  /** The roles whose handoff hold this move released, each woken once. */
  readonly released: readonly string[];
  readonly wakes: readonly { readonly role: string; readonly status: WakeStatus }[];
  /** The registry revision after `complete` or `cancel` selected the harnesses. */
  readonly registry: { readonly revision: number };
}

/** Check the move's order before any registry write; the store transaction checks it again. */
function checkOrder(store: Store, id: string, state: HandoffMove): HandoffView {
  const handoff = requireHandoff(store, id);
  const from: readonly HandoffState[] = HANDOFF_TRANSITIONS[state];
  if (handoff.state !== state && !from.includes(handoff.state)) {
    throw new StoreError("invalid-transition");
  }
  return handoff;
}

/** Make each role's target harness effective on `complete`, or its source on `cancel`. */
function selectHarnesses(
  context: StoreServiceContext,
  roles: Registry,
  handoff: HandoffView,
  state: HandoffMove,
): Registry {
  if (state === "sent" || handoff.state === state) {
    return roles;
  }
  const keys = handoff.roles.map((item) => item.role);
  try {
    if (state === "completed") {
      if (keys.some((role) => roles.roles[role]?.conversations[handoff.to] == null)) {
        throw new StoreError("handoff-target-unbound");
      }
      return switchHarness(context.clock, context.layout, roles, keys, handoff.to);
    }
    let next = roles;
    for (const harness of new Set(handoff.roles.map((item) => item.from))) {
      const source = handoff.roles.filter((item) => item.from === harness).map((item) => item.role);
      next = switchHarness(context.clock, context.layout, next, source, harness);
    }
    return next;
  } catch (error) {
    if (error instanceof RevisionConflict) {
      throw new StoreError("registry-conflict");
    }
    throw error;
  }
}

/**
 * `send`, `complete` or `cancel` a handoff. `send` requires every role ready. `complete`
 * requires a target conversation for every role (`handoff-target-unbound`) and makes the target
 * harness effective for the scope; `cancel` makes each role's source harness effective again.
 * Both release the handoff holds and wake each released role once on its now effective harness.
 * Repeating the current state is a no-op.
 */
export async function storeHandoffMove(
  context: StoreServiceContext,
  request: { readonly id: string; readonly state: HandoffMove },
): Promise<HandoffMoveOutput> {
  const roles = registry(context);
  const actor: Actor = identifyCaller(roles, context.env);
  return withStore(context, async (store) => {
    const handoff = checkOrder(store, request.id, request.state);
    const next = selectHarnesses(context, roles, handoff, request.state);
    const result = moveHandoff(store, actor, request.id, request.state);
    const wakes = [];
    for (const role of result.released) {
      // One guarded wake per released role, each on its own fresh registry read.
      // eslint-disable-next-line no-await-in-loop
      wakes.push({ role, status: (await wakeOwner(context, store, role)).status });
    }
    return { ...result, registry: { revision: next.revision }, schema: 1 as const, wakes };
  });
}

/** The named handoff, or the latest one, with its holds; null when there is none. */
export async function storeHandoffShow(
  context: StoreServiceContext,
  request: { readonly id?: string },
): Promise<{
  readonly schema: 1;
  readonly handoff: HandoffView | null;
  readonly holds: readonly HoldView[];
}> {
  return withStore(
    context,
    (store) => {
      const handoff =
        request.id === undefined ? latestHandoff(store) : readHandoff(store, request.id);
      if (request.id !== undefined && handoff === null) {
        throw new StoreError("handoff-missing");
      }
      return {
        handoff,
        holds: handoff === null ? [] : handoffHolds(store, handoff),
        schema: 1 as const,
      };
    },
    { createMissing: false },
  );
}
