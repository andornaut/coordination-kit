// `role join` binds the calling session to a role and records its session start; handoffs move
// roles between harnesses. Identity comes from the session binding: `role join` and `handoff ready`
// without an address need a session, while `handoff open|send|complete|cancel` and
// `handoff ready ADDRESS` attribute a plain shell to the operator. A handoff's recorded target may
// also run `handoff ready ADDRESS` for its own role and `handoff send|complete` for its own
// handoff. `handoff show` and `handoff wait` take no caller.
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { performance } from "node:perf_hooks";

import { claudeProjectsDir, clearPredecessor } from "../../adapters/claude/lineage.ts";
import { verifyResetThread } from "../../adapters/codex/rebind.ts";
import { connectControl } from "../../adapters/codex/rpc.ts";
import {
  MistralHookError,
  mistralSessionEnd,
  mistralSessionView,
  withMistralStart,
} from "../../adapters/mistral/session.ts";
import { resolveCodexControlSocket } from "../../adapters/shared/endpoints.ts";
import {
  AddressError,
  parseAddress,
  resolveRecipient,
  resolveTargetList,
} from "../../core/address.ts";
import { isIgnored, systemGit } from "../../core/git.ts";
import { CONVERSATION_ID_PATTERN } from "../../core/validate.ts";
import { resolveConversation, resolveHarness } from "../../registry/resolve.ts";
import { codexNativeDirectory, roleWorkingDirectory } from "../../registry/roleDirectory.ts";
import type { Harness, Registry, RegistryDraft } from "../../registry/schema.ts";
import {
  applyHarness,
  setClearedFrom,
  setCodexResetFrom,
  switchHarness,
} from "../../registry/selection.ts";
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
import { isOpenMessageState } from "../messages/states.ts";
import type { WakeStatus } from "../messages/wake.ts";
import { ReasonedStoreError, StoreError } from "../types.ts";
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
  recordHandoffTarget,
  recordSession,
  requireHandoff,
} from "./handoffs.ts";
import {
  identifyCaller,
  identifyCallerOrTarget,
  isOperator,
  type SessionActor,
  sessionOf,
} from "./identity.ts";

/** The orientation `role join` prints once the session has started. */
export interface SessionOutput {
  readonly schema: 1;
  readonly role: string;
  readonly harness: Harness;
  readonly conversation: string;
  /**
   * True when this `role join` wrote the binding: a first bind, or a rebind after /clear or
   * --replace.
   */
  readonly bound: boolean;
  readonly registry: {
    readonly revision: number;
    readonly phase: string | null;
    readonly ownership: string;
  };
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
  /** Present only when this `role join` rebound the role after a Claude /clear. */
  readonly rotation?: { readonly from: string; readonly revision: number };
  /** Present only when this `role join` took the role over with --replace. */
  readonly replaced?: { readonly from: string; readonly revision: number };
}

/**
 * What `role join` prints for a session on a handoff's target harness: the conversation is
 * registered for the role and recorded as the handoff's target; the role stays on its source
 * harness until `handoff complete`, which starts the target's session.
 */
export interface HandoffTargetOutput {
  readonly schema: 1;
  readonly role: string;
  readonly harness: Harness;
  readonly conversation: string;
  /** True when this join recorded the session as the role's target in the handoff. */
  readonly bound: boolean;
  readonly registry: { readonly revision: number };
  readonly handoff: { readonly id: string; readonly state: HandoffState };
  /** Present only when this join took over the target with --replace: the conversation replaced. */
  readonly replaced?: { readonly from: string };
}

export type JoinOutput = SessionOutput | HandoffTargetOutput;

type Session = NonNullable<ReturnType<typeof sessionOf>>;

/** Point a role bound to another conversation on the session's harness at `role join --replace`. */
function roleBound(): never {
  throw new ReasonedStoreError("role-bound", "take it over with role join --replace");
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
function sessionRole(
  roles: Registry,
  context: StoreServiceContext,
  session: Session,
): string | null {
  try {
    return identifyCaller(roles, context.env, context.layout, undefined, session).role;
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
 * Claude /clear the transcript proves (`cleared`), which appends the replaced conversation to the
 * role's /clear chain, or with `role join --replace`, which empties a Claude chain. The role must
 * not be held (`session-held`) or in an open handoff (`refuse`).
 */
async function rebind(
  context: StoreServiceContext,
  roles: Registry,
  session: Session,
  role: string,
  cleared: boolean,
  refuse: () => never,
  prepare: (role: string) => void,
): Promise<{ readonly from: string; readonly next: Registry }> {
  held(roles.roles[role]);
  const open = await withStore(context, (store) => openHandoffsFor(store, role).length, {
    existingOnly: true,
  });
  if (open > 0) {
    refuse();
  }
  prepare(role);
  const from = resolveConversation(roles, role)!;
  const next = writeRegistry(context, roles, (draft) => {
    const record = draft.roles[role]!;
    record.conversations[session.harness] = session.nativeId;
    if (session.harness === "claude") {
      const earlier = (record.clearedFrom ?? []).filter(
        (id) => id !== from && id !== session.nativeId,
      );
      setClearedFrom(record, cleared ? [...earlier, from] : []);
    } else if (session.harness === "codex") {
      setCodexResetFrom(record, []);
    }
  });
  return { from, next };
}

/**
 * Bind a role with no conversation on its effective harness to the session, making the session's
 * harness the role's harness. Without a registry, this writes the first one, with the session's
 * harness as the default.
 */
function firstBind(
  context: StoreServiceContext,
  roles: Registry | undefined,
  session: Session,
  role: string,
): Registry {
  const bind = (draft: RegistryDraft) => {
    draft.roles[role] ??= { conversations: {}, ownership: "active" };
    draft.roles[role].conversations[session.harness] = session.nativeId;
    if (session.harness === "claude") {
      setClearedFrom(draft.roles[role], []);
    } else if (session.harness === "codex") {
      setCodexResetFrom(draft.roles[role], []);
    }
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

/** Rebind a Codex role after Workspace Kit has observed a reset in its managed pane. */
export async function storeRoleRebind(
  context: StoreServiceContext,
  request: {
    readonly address: string;
    readonly from: string;
    readonly to: string;
    readonly version: string;
  },
) {
  const { from, to } = request;
  if (!CONVERSATION_ID_PATTERN.test(from) || !CONVERSATION_ID_PATTERN.test(to) || from === to) {
    throw new ReasonedStoreError(
      "invalid-native-id",
      "supply distinct canonical UUIDs for --from and --to",
    );
  }
  const role = configuredRole(context, request.address);
  const roles = registry(context);
  const record = roles.roles[role];
  if (record === undefined || resolveHarness(roles, role) !== "codex") {
    throw new StoreError("rebind-not-codex");
  }
  const caller = identifyCaller(roles, context.env, context.layout);
  if (
    !isOperator(caller) &&
    (caller.role !== role ||
      caller.nativeId !== resolveConversation(roles, role) ||
      sessionOf(context.env, context.layout)?.nativeId !== caller.nativeId)
  ) {
    throw new StoreError("not-owner");
  }
  const current = resolveConversation(roles, role);
  const key = `rebind:${to}`;
  return withStore(context, async (store) => {
    const check = () => {
      if (registry(context).revision !== roles.revision) {
        throw new StoreError("registry-conflict");
      }
      if (openHandoffsFor(store, role).length > 0) {
        inHandoff();
      }
      registeredElsewhere(roles, role, to);
      const prior = store.event(`session.started:${key}`);
      const exact =
        prior?.kind === "session.started" &&
        prior.payload.role === role &&
        prior.payload.harness === "codex" &&
        prior.payload.nativeId === to &&
        prior.payload.replaced === from;
      if (
        current === to &&
        record.codexResetFrom?.at(-1) === from &&
        (prior === undefined || exact)
      ) {
        return true;
      }
      if (current !== from || prior !== undefined || record.codexResetFrom?.includes(to)) {
        throw new StoreError("rebind-source-mismatch");
      }
      return false;
    };
    const output = (revision: number, seq: number, duplicate: boolean) => ({
      bound: !duplicate,
      conversation: to,
      duplicate,
      harness: "codex" as const,
      registry: { revision },
      replaced: { from, revision },
      role,
      schema: 1 as const,
      seq,
    });
    const start = () =>
      recordSession(
        store,
        { nativeId: to, role },
        {
          harness: "codex",
          key,
          replaced: from,
          version: request.version,
        },
      );
    const retrySeq = store.transaction(() => {
      if (!check()) {
        return undefined;
      }
      const prior = store.event(`session.started:${key}`);
      if (prior !== undefined) {
        return prior.seq;
      }
      // Prune keeps the latest session per role, so a later join may replace the reset receipt.
      const latest = store.index.get("sessions", [role]);
      if (latest?.harness === "codex" && latest.native_id === to) {
        return Number(latest.seq);
      }
      return start().seq;
    });
    if (retrySeq !== undefined) {
      return output(roles.revision, retrySeq, true);
    }
    let reason: string | null;
    try {
      const root = realpathSync(context.layout.root);
      const cwd = realpathSync(roleWorkingDirectory(root, context.layout.config, role));
      const codexNativeCwd = realpathSync(codexNativeDirectory(root, context.layout.config, role));
      const client = await connectControl(
        performance.now() + 15_000,
        resolveCodexControlSocket({ env: context.env }).path,
      );
      try {
        reason = await verifyResetThread(client, {
          codexNativeCwd,
          cwd,
          from,
          thread: to,
        });
      } finally {
        client.close();
      }
    } catch {
      throw new StoreError("rebind-native-unavailable");
    }
    if (reason !== null) {
      throw new ReasonedStoreError("rebind-thread-unverified", reason);
    }
    return store.transaction(() => {
      check();
      const event = start();
      const next = writeRegistry(context, roles, (draft) => {
        const target = draft.roles[role]!;
        target.conversations.codex = to;
        setCodexResetFrom(target, [
          ...(target.codexResetFrom ?? []).filter((id) => id !== from),
          from,
        ]);
      });
      return output(next.revision, event.seq, false);
    });
  });
}

/** Resolve a hook's exact configured role and ensure marker state stays in ignored storage. */
function mistralHookRole(context: StoreServiceContext, address: string): string {
  if (context.env.VIBE_SESSION === "1") {
    throw new StoreError("caller-unbound");
  }
  const role = configuredRole(context, address);
  if (role !== address) {
    throw new StoreError("role-unconfigured");
  }
  if (!isIgnored(systemGit(context.env), context.layout.root, ".coordination-kit/")) {
    throw new StoreError("state-not-ignored");
  }
  return role;
}

export async function storeMistralJoin(
  context: StoreServiceContext,
  request: Parameters<typeof storeJoin>[1] & { readonly address: string },
  raw: unknown,
): Promise<JoinOutput> {
  const role = mistralHookRole(context, request.address);
  try {
    return await withMistralStart(context.layout, role, raw, async (marker, previous, source) => {
      const roles = optionalRegistry(context);
      registeredElsewhere(roles, role, marker.nativeId);
      const current = roles?.roles[role] === undefined ? null : resolveConversation(roles, role);
      const clear =
        source === "clear" &&
        previous !== null &&
        previous.nativeId !== marker.nativeId &&
        current === previous.nativeId &&
        roles !== undefined &&
        resolveHarness(roles, role) === "mistral";
      if (source === "clear" && !clear && request.replace !== true && current !== marker.nativeId) {
        throw new StoreError("caller-unbound");
      }
      return storeJoin(
        context,
        {
          ...request,
          replace: request.replace === true || clear,
          ...(clear && previous !== null ? { mistralPrevious: previous.nativeId } : {}),
        },
        sessionOf(context.env, context.layout, marker),
      );
    });
  } catch (error) {
    if (error instanceof MistralHookError) {
      throw new StoreError(error.code);
    }
    throw error;
  }
}

export function storeMistralEnd(context: StoreServiceContext, address: string, raw: unknown) {
  try {
    return mistralSessionEnd(context.layout, mistralHookRole(context, address), raw);
  } catch (error) {
    if (error instanceof MistralHookError) {
      throw new StoreError(error.code);
    }
    throw error;
  }
}

/**
 * Bind the calling session to the role `address` names and record its session start, or resume
 * the session's existing binding without an address. A plain shell is `session-required`.
 *
 * - A role with no conversation on its effective harness is bound to the session, which also
 *   makes the session's harness the role's harness (`bound`), unless joining as a handoff target.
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
    readonly mistralPrevious?: string;
    readonly version: string;
    readonly cwd: string;
    /** Runs once the role is known and before the join writes anything; a throw refuses it. */
    readonly prepare?: (role: string) => void;
  },
  session = sessionOf(context.env, context.layout),
): Promise<JoinOutput> {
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
  if (session.role !== undefined && target !== null && target !== session.role) {
    throw new StoreError("caller-bound");
  }
  const roles = optionalRegistry(context);
  if (
    request.mistralPrevious !== undefined &&
    (roles === undefined ||
      target === null ||
      roles.roles[target] === undefined ||
      resolveHarness(roles, target) !== "mistral" ||
      resolveConversation(roles, target) !== request.mistralPrevious)
  ) {
    throw new StoreError("caller-unbound");
  }
  const current = roles === undefined ? null : sessionRole(roles, context, session);
  const prepare = (role: string): void => request.prepare?.(role);
  if (current !== null) {
    if (target !== null && target !== current) {
      throw new StoreError("caller-bound");
    }
    held(roles!.roles[current]!);
    prepare(current);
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
    const { from, next } = await rebind(
      context,
      roles!,
      session,
      cleared!.role,
      true,
      unbound,
      prepare,
    );
    return startSession(context, next, cleared!.role, request, {
      rotation: { from, revision: next.revision },
    });
  }
  registeredElsewhere(roles, target, session.nativeId);
  const record = roles?.roles[target];
  if (record !== undefined) {
    const handoff = await withStore(
      context,
      (store) => openHandoffsFor(store, target).find((item) => item.to === session.harness),
      { existingOnly: true },
    );
    if (handoff !== undefined) {
      return joinHandoffTarget(context, roles!, session, target, request.replace === true);
    }
  }
  if (record === undefined || resolveConversation(roles!, target) === null) {
    held(record);
    prepare(target);
    const next = firstBind(context, roles, session, target);
    return startSession(context, next, target, request, { bound: true });
  }
  const sameHarness = resolveHarness(roles!, target) === session.harness;
  if (request.replace === true) {
    if (!sameHarness) {
      return joinHandoffTarget(context, roles!, session, target, true);
    }
    const { from, next } = await rebind(
      context,
      roles!,
      session,
      target,
      false,
      inHandoff,
      prepare,
    );
    return startSession(context, next, target, request, {
      replaced: { from, revision: next.revision },
    });
  }
  if (sameHarness) {
    const cleared = clearedFrom(context, roles!, session);
    if (cleared?.role !== target) {
      roleBound();
    }
    const { from, next } = await rebind(context, roles!, session, target, true, inHandoff, prepare);
    return startSession(context, next, target, request, {
      rotation: { from, revision: next.revision },
    });
  }
  return joinHandoffTarget(context, roles!, session, target, false);
}

/**
 * Register the session as `role`'s conversation on the target harness of its open handoff and
 * record it as the handoff's target. Another conversation already recorded as the target is
 * `handoff-target-bound` unless `replace`. Without such a handoff, `replace` is
 * `replace-other-harness` and a plain join `role-bound`.
 */
function joinHandoffTarget(
  context: StoreServiceContext,
  roles: Registry,
  session: Session,
  role: string,
  replace: boolean,
): Promise<HandoffTargetOutput> {
  return withStore(context, (store) =>
    store.transaction(() => {
      const handoff = openHandoffsFor(store, role).find((item) => item.to === session.harness);
      if (handoff === undefined) {
        roleElsewhere(replace ? "replace-other-harness" : "role-bound");
      }
      const { target } = handoff.roles.find((item) => item.role === role)!;
      if (target !== null && target !== session.nativeId && !replace) {
        throw new ReasonedStoreError(
          "handoff-target-bound",
          "take the target over with role join --replace",
        );
      }
      const next =
        roles.roles[role]!.conversations[session.harness] === session.nativeId
          ? roles
          : writeRegistry(context, roles, (draft) => {
              draft.roles[role]!.conversations[session.harness] = session.nativeId;
              if (session.harness === "claude") {
                setClearedFrom(draft.roles[role]!, []);
              } else if (session.harness === "codex") {
                setCodexResetFrom(draft.roles[role]!, []);
              }
            });
      const recorded = recordHandoffTarget(
        store,
        { nativeId: session.nativeId, role },
        { handoff, nativeId: session.nativeId, replace, role },
      );
      return {
        bound: !recorded.duplicate,
        conversation: session.nativeId,
        handoff: { id: handoff.id, state: handoff.state },
        harness: session.harness,
        registry: { revision: next.revision },
        ...(recorded.replaced === null ? {} : { replaced: { from: recorded.replaced } }),
        role,
        schema: 1,
      };
    }),
  );
}

/**
 * Record a `session.started` event for `role`, naming the conversation a rebind replaced, and
 * print its orientation: binding, registry phase and ownership, counts of pending questions, active
 * holds that cover it and open inbox messages, and its open handoffs. A held role is refused.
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
      .filter((message) => message.to_role === role && isOpenMessageState(message.state));
    const pending =
      harness === "codex"
        ? listQuestions(store, { role, states: ["pending"] }).filter(
            (question) => question.codex !== undefined,
          )
        : [];
    return {
      bound:
        change.bound === true || change.rotation !== undefined || change.replaced !== undefined,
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
  const actor = identifyCaller(roles, context.env, context.layout);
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
 * calling session marks its own role from its own harness, so a handoff target is `not-source`,
 * and a plain shell is `session-required`. With an address, another session, the operator or the
 * role's own target recovers a role whose source session has ended; a target may name only its own
 * role (`caller-unbound` otherwise). The role must be in an open handoff (`not-in-handoff`) and
 * still on its source harness (`not-source`).
 */
export async function storeHandoffReady(
  context: StoreServiceContext,
  request: { readonly address?: string },
): Promise<HandoffOutput> {
  const roles = registry(context);
  const role = request.address === undefined ? undefined : configuredRole(context, request.address);
  if (role !== undefined && !Object.hasOwn(roles.roles, role)) {
    throw new StoreError("role-unregistered");
  }
  return withStore(context, (store) => {
    const { actor, target } = identifyCallerOrTarget(roles, context.env, context.layout, store);
    if (role === undefined) {
      const session = sessionOf(context.env, context.layout);
      if (session === null) {
        throw new StoreError("session-required");
      }
      return {
        ...readyHandoff(store, actor, { harness: session.harness, role: actor.role! }),
        schema: 1 as const,
      };
    }
    if (target && actor.role !== role) {
      throw new StoreError("caller-unbound");
    }
    return {
      ...readyHandoff(store, actor, { harness: resolveHarness(roles, role), role }),
      schema: 1 as const,
    };
  });
}

export interface HandoffMoveOutput extends HandoffOutput {
  /** The roles whose handoff hold this move released, each woken once. */
  readonly released: readonly string[];
  /** On `complete`: each role's target session, started by the move. */
  readonly started: readonly {
    readonly role: string;
    readonly conversation: string;
    readonly seq: number;
  }[];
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
      // Only a target join during this handoff counts, not an ID left from an earlier one.
      if (
        handoff.roles.some(
          (item) =>
            item.target === null ||
            roles.roles[item.role]?.conversations[handoff.to] !== item.target ||
            (handoff.to === "mistral" &&
              mistralSessionView(context.layout, item.role, item.target) === null),
        )
      ) {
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
 * requires, for every role, a target conversation a target join recorded during this handoff and
 * still registered (`handoff-target-unbound`), makes the target harness effective for the scope
 * and records each target's session start; `cancel` makes each role's source harness effective
 * again. Both release the handoff holds and wake each released role once on its now effective
 * harness. A handoff's own target may `send` and `complete` it, never `cancel` it
 * (`caller-unbound`). Repeating the current state is a no-op.
 */
export async function storeHandoffMove(
  context: StoreServiceContext,
  request: { readonly id: string; readonly state: HandoffMove; readonly version: string },
): Promise<HandoffMoveOutput> {
  const roles = registry(context);
  return withStore(context, async (store) => {
    const { actor, target } = identifyCallerOrTarget(roles, context.env, context.layout, store);
    const handoff = checkOrder(store, request.id, request.state);
    if (
      target &&
      (request.state === "cancelled" || !handoff.roles.some((item) => item.role === actor.role))
    ) {
      throw new StoreError("caller-unbound");
    }
    const { next, result, started } = store.transaction(() => {
      const next = selectHarnesses(context, roles, handoff, request.state);
      const result = moveHandoff(store, actor, request.id, request.state);
      // The target's session starts with the move, as its `role join` would record it afterwards.
      const started =
        request.state === "completed" && !result.duplicate
          ? handoff.roles.map(({ role, target: conversation }) => {
              const event = recordSession(
                store,
                { nativeId: conversation!, role },
                {
                  harness: handoff.to,
                  key: `handoff:${handoff.id}:${role}`,
                  version: request.version,
                },
              );
              return { conversation: conversation!, role, seq: event.seq };
            })
          : [];
      return { next, result, started };
    });
    const wakes = [];
    for (const role of result.released) {
      // One guarded wake per released role, each on its own fresh registry read.
      // eslint-disable-next-line no-await-in-loop
      wakes.push({ role, status: (await wakeOwner(context, store, role)).status });
    }
    return {
      ...result,
      registry: { revision: next.revision },
      schema: 1 as const,
      started,
      wakes,
    };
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
    { existingOnly: true },
  );
}

/** The states `handoff wait --until` names. */
export const HANDOFF_WAIT_UNTIL = ["ready", "sent", "closed"] as const;
export type HandoffWaitUntil = (typeof HANDOFF_WAIT_UNTIL)[number];

/** How often `handoff wait` reads the store. */
const WAIT_POLL_MS = 2000;

/**
 * Whether `handoff` has reached `until`: `ready` once every role is ready (or the handoff has moved
 * on to `sent` or `completed`), `sent` once it is sent or completed, `closed` once it is completed
 * or cancelled. A cancelled handoff never reaches `ready` or `sent`.
 */
function reached(handoff: HandoffView, until: HandoffWaitUntil): boolean {
  switch (until) {
    case "ready":
      return (
        handoff.state !== "cancelled" &&
        (handoff.state !== "preparing" || handoff.roles.every((item) => item.readyAt !== null))
      );
    case "sent":
      return handoff.state === "sent" || handoff.state === "completed";
    default:
      return handoff.state === "completed" || handoff.state === "cancelled";
  }
}

/**
 * Wait until handoff `id` reaches `until`, reading the store every two seconds for at most
 * `timeoutMs`, and print it as `handoff show` does. On timeout the last view carries
 * `timedOut: true`. A missing handoff is `handoff-missing`, and one cancelled before reaching
 * `ready` or `sent` is `handoff-cancelled`.
 */
export async function storeHandoffWait(
  context: StoreServiceContext,
  request: { readonly id: string; readonly until: HandoffWaitUntil; readonly timeoutMs: number },
  ports: { readonly now: () => number; readonly sleep: (ms: number) => Promise<void> } = {
    now: Date.now,
    sleep: (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }),
  },
): Promise<Awaited<ReturnType<typeof storeHandoffShow>> & { readonly timedOut?: true }> {
  const deadline = ports.now() + request.timeoutMs;
  for (;;) {
    // Each read sees the journal as other processes left it.
    // eslint-disable-next-line no-await-in-loop
    const shown = await storeHandoffShow(context, { id: request.id });
    const handoff = shown.handoff!;
    if (reached(handoff, request.until)) {
      return shown;
    }
    if (handoff.state === "cancelled") {
      throw new StoreError("handoff-cancelled");
    }
    const left = deadline - ports.now();
    if (left <= 0) {
      return { ...shown, timedOut: true };
    }
    // eslint-disable-next-line no-await-in-loop
    await ports.sleep(Math.min(WAIT_POLL_MS, left));
  }
}
