// The writer fence: a caller is the registered session whose harness and conversation ID are the
// calling session's, acting for its crew, or the operator when no session variable is set. A Claude
// subagent shares its parent's session ID; a Codex child thread acts as the nearest spawn ancestor
// its rollout proves registered on Codex.
import { codexSessionsDir, spawnAncestor } from "../../adapters/codex/lineage.ts";
import {
  mistralAncestor,
  mistralSession,
  type MistralSessionView,
} from "../../adapters/mistral/session.ts";
import { OPERATOR, parseAddress, WATCHDOG } from "../../core/address.ts";
import { type Layout, rootApp } from "../../core/configuration/layout.ts";
import { sessionWithConversation } from "../../registry/crews.ts";
import type { Harness, Registry } from "../../registry/schema.ts";
import { type Actor, ReasonedStoreError, StoreError } from "../types.ts";

/** The environment variable each harness sets to the running conversation's conversation ID. */
const CONVERSATION_VARIABLES: Readonly<Partial<Record<Harness, string>>> = {
  claude: "CLAUDE_CODE_SESSION_ID",
  codex: "CODEX_THREAD_ID",
};

/** Coordination Kit's own sender writes as the watchdog, with no conversation ID and no worker. */
export function systemSender(actor: Actor, sender: string | null): boolean {
  return (
    sender === WATCHDOG &&
    actor.crew === sender &&
    actor.conversation === null &&
    actor.worker === undefined
  );
}

/** A plain shell's writes: the reserved operator identity. */
export const OPERATOR_ACTOR: Actor = { conversation: null, crew: OPERATOR };

/** The reserved sender of reports Coordination Kit stores itself, such as wake failure reports. */
export const WATCHDOG_ACTOR: Actor = { conversation: null, crew: WATCHDOG };

/** A registered session as a caller: `crew` is its crew and `session` its name. */
export type SessionActor = Actor & {
  readonly crew: string;
  readonly conversation: string;
  readonly session: string;
};

/** The conversation ID per harness variable that is set. */
function sessionIds(env: NodeJS.ProcessEnv): Partial<Record<Harness, string>> {
  const ids: Partial<Record<Harness, string>> = {};
  for (const [harness, name] of Object.entries(CONVERSATION_VARIABLES) as [Harness, string][]) {
    const value = env[name];
    if (value !== undefined && value !== "") {
      ids[harness] = value;
    }
  }
  return ids;
}

/** The harness and conversation ID of the calling session, or null for a plain shell. */
export function sessionOf(
  env: NodeJS.ProcessEnv,
  layout?: Layout,
  verifiedHook?: MistralSessionView & { readonly crew: string },
): { readonly harness: Harness; readonly conversation: string; readonly crew?: string } | null {
  const entries = Object.entries(sessionIds(env)) as [Harness, string][];
  const ancestor = mistralAncestor();
  if (env.VIBE_SESSION === "1" || ancestor !== null || verifiedHook !== undefined) {
    if (entries.length !== 0) {
      throw new StoreError("caller-ambiguous");
    }
    const marker =
      layout === undefined || ancestor === null
        ? null
        : verifiedHook?.pid === ancestor.pid && verifiedHook.startTime === ancestor.startTime
          ? verifiedHook
          : mistralSession(layout, ancestor);
    if (marker === null) {
      throw new StoreError("caller-unbound");
    }
    return { conversation: marker.conversation, crew: marker.crew, harness: "mistral" };
  }
  if (entries.length === 0) {
    return null;
  }
  if (entries.length > 1) {
    throw new StoreError("caller-ambiguous");
  }
  const [[harness, conversation]] = entries as [[Harness, string]];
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
    : { conversation, crew: session.crew, session: session.name };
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
 * spawn ancestor registered on Codex. Both session variables set is `caller-ambiguous`; a session
 * that is not registered is `caller-unbound`.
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
  if (match === undefined || (session.crew !== undefined && match.crew !== session.crew)) {
    throw new StoreError("caller-unbound");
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
  return actor.crew === OPERATOR && actor.conversation === null && actor.worker === undefined;
}

/**
 * Refuse a caller that may not act on another session: only the operator or a session of the app
 * at `.` may. Any other caller is refused with `crew-not-authorized`.
 */
export function rootCaller(layout: Layout, actor: Actor): void {
  const root = rootApp(layout);
  if (
    isOperator(actor) ||
    (root !== null && actor.crew !== null && parseAddress(actor.crew).app === root)
  ) {
    return;
  }
  throw new ReasonedStoreError(
    "crew-not-authorized",
    root === null ? "run as the operator" : `run as the operator or a session of ${root}`,
  );
}
