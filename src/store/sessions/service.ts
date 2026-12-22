// `role join` binds the calling session to a role and records its session start. Identity comes
// from the session binding.
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { performance } from "node:perf_hooks";

import { claudeProjectsDir, clearPredecessor } from "../../adapters/claude/lineage.ts";
import { verifyResetThread } from "../../adapters/codex/rebind.ts";
import { connectControl } from "../../adapters/codex/rpc.ts";
import {
  MistralHookError,
  mistralSessionEnd,
  withMistralStart,
} from "../../adapters/mistral/session.ts";
import { resolveCodexControlSocket } from "../../adapters/shared/endpoints.ts";
import { parseAddress, resolveRecipient } from "../../core/address.ts";
import { isIgnored, systemGit } from "../../core/git.ts";
import { CONVERSATION_ID_PATTERN } from "../../core/validate.ts";
import { resolveConversation, resolveHarness } from "../../registry/resolve.ts";
import { codexNativeDirectory, roleWorkingDirectory } from "../../registry/roleDirectory.ts";
import type { Harness, Registry, RegistryDraft } from "../../registry/schema.ts";
import { applyHarness, setClearedFrom, setCodexResetFrom } from "../../registry/selection.ts";
import { createRegistry, RevisionConflict, updateRegistry } from "../../registry/store.ts";
import { refusing } from "../addresses.ts";
import { optionalRegistry, registry, type StoreServiceContext, withStore } from "../context.ts";
import { holdsRole, listQuestions, type QuestionView } from "../decisions/questions.ts";
import { isOpenMessageState } from "../messages/states.ts";
import { ReasonedStoreError, StoreError } from "../types.ts";
import { identifyCaller, isOperator, type SessionActor, sessionOf } from "./identity.ts";
import { recordSession } from "./sessions.ts";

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

type Session = NonNullable<ReturnType<typeof sessionOf>>;

/** Point a role bound to another conversation on the session's harness at `role join --replace`. */
function roleBound(): never {
  throw new ReasonedStoreError("role-bound", "take it over with role join --replace");
}

function held(record: { readonly phase?: string } | undefined): void {
  if (record?.phase === "held" || record?.phase === "source-held") {
    throw new ReasonedStoreError("session-held", `phase ${record.phase}`);
  }
}

/**
 * The one configured role an address names; see `resolveRecipient`. `APP` alone of an app with
 * several roles is `role-ambiguous`; an unknown app or role is `role-unconfigured`.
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
    return identifyCaller(roles, context.env, context.layout, session).role;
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
 * not be held (`session-held`).
 */
function rebind(
  context: StoreServiceContext,
  roles: Registry,
  session: Session,
  role: string,
  cleared: boolean,
  prepare: (role: string) => void,
): { readonly from: string; readonly next: Registry } {
  held(roles.roles[role]);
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
): Promise<SessionOutput> {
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
 *   makes the session's harness the role's harness (`bound`).
 * - A role bound to another conversation is `role-bound`, unless a Claude /clear transcript
 *   proves the session succeeds that binding (rebound, with `rotation`) or `replace` takes it over
 *   on the same harness (rebound, with `replaced`). `replace` for a role on the other harness is
 *   `replace-other-harness`.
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
): Promise<SessionOutput> {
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
    const { from, next } = rebind(context, roles!, session, cleared!.role, true, prepare);
    return startSession(context, next, cleared!.role, request, {
      rotation: { from, revision: next.revision },
    });
  }
  registeredElsewhere(roles, target, session.nativeId);
  const record = roles?.roles[target];
  if (record === undefined || resolveConversation(roles!, target) === null) {
    held(record);
    prepare(target);
    const next = firstBind(context, roles, session, target);
    return startSession(context, next, target, request, { bound: true });
  }
  const sameHarness = resolveHarness(roles!, target) === session.harness;
  if (request.replace === true) {
    if (!sameHarness) {
      throw new StoreError("replace-other-harness");
    }
    const { from, next } = rebind(context, roles!, session, target, false, prepare);
    return startSession(context, next, target, request, {
      replaced: { from, revision: next.revision },
    });
  }
  if (sameHarness) {
    const cleared = clearedFrom(context, roles!, session);
    if (cleared?.role !== target) {
      roleBound();
    }
    const { from, next } = rebind(context, roles!, session, target, true, prepare);
    return startSession(context, next, target, request, {
      rotation: { from, revision: next.revision },
    });
  }
  return roleBound();
}

/**
 * Record a `session.started` event for `role`, naming the conversation a rebind replaced, and
 * print its orientation: binding, registry phase and ownership, counts of pending questions, active
 * holds that cover it and open inbox messages. A held role is refused.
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
