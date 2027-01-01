// The writer fence: a caller is the registered session whose harness and conversation ID are the
// calling session's, acting for its role, or the operator when no session variable is set. A Claude, Grok or Pi
// subagent has its parent's session ID; a Codex child thread acts as the nearest spawn ancestor
// its rollout proves registered on Codex.
import { codexSessionsDir, spawnAncestor } from "../../adapters/codex/lineage.ts";
import { CONVERSATION_VARIABLES, conversationIn } from "../../adapters/shared/caller.ts";
import { OPERATOR, parseAddress, WATCHDOG } from "../../core/address.ts";
import { coordinatorProject, type Layout } from "../../core/configuration/layout.ts";
import type { Harness, Registry, SessionRecord } from "../../registry/schema.ts";
import { sessionWithConversation } from "../../registry/sessions.ts";
import { type Actor, ReasonedStoreError, StoreError } from "../types.ts";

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

type CallingSession = { readonly harness: Harness; readonly conversation: string };

/** The refusal in the shell of a Vibe that got no session ID. */
function vibeUnknown(): StoreError {
  return new ReasonedStoreError(
    "caller-unbound",
    "this Vibe was not started by Coordination Kit, so its session is unknown; exit it and run " +
      "session start ADDRESS --harness vibe",
  );
}

/**
 * The harness and conversation ID of the calling session, or null for a plain shell. Vibe passes its
 * environment to its shell and names no session of its own there. So in it Claude, Codex or Grok, which
 * runs in that shell, counts first, then the Vibe that the kit started, then the Pi Roam or Pi session
 * whose model Vibe runs.
 */
export function sessionOf(env: NodeJS.ProcessEnv): CallingSession | null {
  const found = (harnesses: readonly Harness[]) =>
    harnesses.flatMap((harness): CallingSession[] => {
      const conversation = conversationIn(env, harness);
      return conversation ? [{ conversation, harness }] : [];
    });
  let sessions = found(["claude", "codex", "grok", "vibe", "pi-roam", "pi"]);
  if (env.VIBE_SESSION === "1" || sessions.some(({ harness }) => harness === "vibe")) {
    const nearest = found(["claude", "codex", "grok"]);
    sessions = nearest.length > 0 ? nearest : sessions.slice(0, 1);
    if (sessions.length === 0) {
      throw vibeUnknown();
    }
  }
  if (sessions.length > 1) {
    throw new StoreError("caller-ambiguous");
  }
  return sessions[0] ?? null;
}

const actorOf = ({ address, conversation, name }: SessionRecord): SessionActor => ({
  address,
  conversation,
  session: name,
});

function registered(
  registry: Registry,
  harness: Harness,
  conversation: string,
): SessionActor | undefined {
  const session = sessionWithConversation(registry, harness, conversation);
  return session && actorOf(session);
}

/** The Grok session that left the conversation of its launch, which its window goes on naming. */
function launchedGrok(registry: Registry, env: NodeJS.ProcessEnv): SessionActor | undefined {
  const launched = env[CONVERSATION_VARIABLES.grok];
  const session = registry.sessions.find(
    ({ clearedFrom, harness }) =>
      harness === "grok" && launched !== undefined && clearedFrom?.includes(launched) === true,
  );
  return session && actorOf(session);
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
  session = sessionOf(env),
): Actor {
  if (session === null) {
    return OPERATOR_ACTOR;
  }
  const match =
    registered(registry, session.harness, session.conversation) ??
    (session.harness === "codex"
      ? codexAncestor(registry, env, session.conversation)
      : session.harness === "grok"
        ? launchedGrok(registry, env)
        : undefined);
  if (match === undefined) {
    throw callerUnbound();
  }
  return match;
}

/** The calling session. A plain shell is `session-required`. */
export function identifySession(registry: Registry, env: NodeJS.ProcessEnv): SessionActor {
  const actor = identifyCaller(registry, env);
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
export function callerIn(registry: Registry | undefined, env: NodeJS.ProcessEnv): Actor {
  if (registry !== undefined) {
    return identifyCaller(registry, env);
  }
  if (sessionOf(env) !== null) {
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
 * Refuse a caller that may not administer the workspace: only the operator or a session of the
 * coordinator may. Any other caller is refused with `caller-unauthorized`.
 */
export function rootCaller(layout: Layout, actor: Actor): void {
  const coordinator = coordinatorProject(layout);
  authorizeCaller(
    actor,
    (address) => coordinator !== null && parseAddress(address).project === coordinator,
    coordinator,
  );
}
