// The writer fence: a caller is the registered session whose harness and conversation ID are the
// calling session's, acting for its role, or the operator when no session variable is set. A Claude
// subagent shares its parent's session ID; a Codex child thread acts as the nearest spawn ancestor
// its rollout proves registered on Codex.
import { codexSessionsDir, spawnAncestor } from "../../adapters/codex/lineage.ts";
import { CONVERSATION_VARIABLES, withoutCaller } from "../../adapters/shared/caller.ts";
import type { Frontend } from "../../adapters/shared/process.ts";
import { vibeAncestor, vibeSession } from "../../adapters/vibe/session.ts";
import { OPERATOR, parseAddress, WATCHDOG } from "../../core/address.ts";
import { type Layout, rootProject } from "../../core/configuration/layout.ts";
import type { Harness, Registry } from "../../registry/schema.ts";
import { sessionWithConversation } from "../../registry/sessions.ts";
import { type Actor, ReasonedStoreError, StoreError } from "../types.ts";

/**
 * Marks the environment of `withoutSession`. A copy keeps it, and a child process never gets it.
 */
const operator = Symbol("operator");

/**
 * `env` as the operator's: without the variables that name a calling session, and marked, because a
 * Vibe session is also known by the processes above this one.
 */
export function withoutSession(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.assign(withoutCaller(env), { [operator]: true });
}

/** Coordination Kit's own sender writes as the watchdog, with no conversation ID and no worker. */
export function systemSender(actor: Actor, sender: string | null): boolean {
  return (
    sender === WATCHDOG &&
    actor.address === sender &&
    actor.conversation === null &&
    actor.worker === undefined
  );
}

/** A plain shell's writes: the reserved operator identity. */
export const OPERATOR_ACTOR: Actor = { address: OPERATOR, conversation: null };

/** The reserved sender of reports Coordination Kit stores itself, such as wake failure reports. */
export const WATCHDOG_ACTOR: Actor = { address: WATCHDOG, conversation: null };

/** A registered session as a caller: `address` is its role and `session` its name. */
export type SessionActor = Actor & {
  readonly address: string;
  readonly conversation: string;
  readonly session: string;
};

/** The refusal of a session no role has, naming the command that joins one. */
export function callerUnbound(): StoreError {
  return new ReasonedStoreError(
    "caller-unbound",
    "join a role first: session join ADDRESS, a name that session list prints",
  );
}

/** The harness and conversation ID of each harness variable that is set. */
function sessionIds(env: NodeJS.ProcessEnv): [Harness, string][] {
  return (Object.entries(CONVERSATION_VARIABLES) as [Harness, string][]).flatMap(
    ([harness, name]) => (env[name] ? [[harness, env[name]] as [Harness, string]] : []),
  );
}

/** The harness and conversation ID of the calling session, or null for a plain shell. */
export function sessionOf(
  env: NodeJS.ProcessEnv,
  layout?: Layout,
  verifiedHook?: Frontend & { readonly address: string },
): { readonly harness: Harness; readonly conversation: string; readonly address?: string } | null {
  if (operator in env) {
    return null;
  }
  const entries = sessionIds(env);
  const ancestor = vibeAncestor();
  if (env.VIBE_SESSION === "1" || ancestor !== null || verifiedHook !== undefined) {
    if (entries.length !== 0) {
      throw new StoreError("caller-ambiguous");
    }
    const marker =
      layout === undefined || ancestor === null
        ? null
        : verifiedHook?.pid === ancestor.pid && verifiedHook.startTime === ancestor.startTime
          ? verifiedHook
          : vibeSession(layout, ancestor);
    if (marker === null) {
      throw new StoreError("caller-unbound");
    }
    return { address: marker.address, conversation: marker.conversation, harness: "vibe" };
  }
  if (entries.length === 0) {
    return null;
  }
  if (entries.length > 1) {
    throw new StoreError("caller-ambiguous");
  }
  const [harness, conversation] = entries[0]!;
  return { conversation, harness };
}

function registered(
  registry: Registry,
  harness: Harness,
  conversation: string,
): SessionActor | undefined {
  const session = sessionWithConversation(registry, harness, conversation);
  return session === undefined
    ? undefined
    : { address: session.address, conversation, session: session.name };
}

/** The session of the nearest Codex spawn ancestor of an unregistered Codex thread. */
function codexAncestor(
  registry: Registry,
  env: NodeJS.ProcessEnv,
  thread: string,
): SessionActor | undefined {
  const sessions = codexSessionsDir(env);
  if (sessions === null) {
    return undefined;
  }
  const ancestor = spawnAncestor(
    sessions,
    thread,
    (id) => registered(registry, "codex", id) !== undefined,
  );
  return ancestor === null ? undefined : registered(registry, "codex", ancestor);
}

/**
 * The calling session, or the operator without a session. A Codex child thread acts as its nearest
 * spawn ancestor registered on Codex. More than one session variable set is `caller-ambiguous`; a
 * session that is not registered is `caller-unbound`.
 */
export function identifyCaller(
  registry: Registry,
  env: NodeJS.ProcessEnv,
  layout: Layout,
  session = sessionOf(env, layout),
): Actor {
  if (session === null) {
    return OPERATOR_ACTOR;
  }
  const match =
    registered(registry, session.harness, session.conversation) ??
    (session.harness === "codex" ? codexAncestor(registry, env, session.conversation) : undefined);
  if (match === undefined || (session.address !== undefined && match.address !== session.address)) {
    throw callerUnbound();
  }
  return match;
}

/** The calling session. A plain shell is `session-required`. */
export function identifySession(
  registry: Registry,
  env: NodeJS.ProcessEnv,
  layout: Layout,
): SessionActor {
  const actor = identifyCaller(registry, env, layout);
  if (actor.conversation === null) {
    throw new StoreError("session-required");
  }
  return actor as SessionActor;
}

/** True for the operator: a caller without a session. */
export function isOperator(actor: Actor): boolean {
  return actor.address === OPERATOR && actor.conversation === null && actor.worker === undefined;
}

/**
 * The caller under `registry`; without a registry, the operator, and a session is `caller-unbound`.
 */
export function callerIn(
  registry: Registry | undefined,
  env: NodeJS.ProcessEnv,
  layout: Layout,
): Actor {
  if (registry !== undefined) {
    return identifyCaller(registry, env, layout);
  }
  if (sessionOf(env, layout) !== null) {
    throw callerUnbound();
  }
  return OPERATOR_ACTOR;
}

/**
 * Refuse with `caller-unauthorized` unless `actor` is the operator or a session of a role `allowed`
 * accepts; the reason names the operator and `project`, when there is one, after `command` when
 * given.
 */
export function authorizeCaller(
  actor: Actor,
  allowed: (address: string) => boolean,
  project: string | null,
  command?: string,
): void {
  if (isOperator(actor) || (actor.address !== null && allowed(actor.address))) {
    return;
  }
  const who =
    project === null ? "run as the operator" : `run as the operator or a session of ${project}`;
  throw new ReasonedStoreError(
    "caller-unauthorized",
    command === undefined ? who : `${command} is not authorized: ${who}`,
  );
}

/**
 * Refuse a caller that may not act on another session: only the operator or a session of the
 * project at `.` may. Any other caller is refused with `caller-unauthorized`.
 */
export function rootCaller(layout: Layout, actor: Actor): void {
  const root = rootProject(layout);
  authorizeCaller(
    actor,
    (address) => root !== null && parseAddress(address).project === root,
    root,
  );
}
