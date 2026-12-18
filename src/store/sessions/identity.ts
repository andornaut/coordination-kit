// The writer fence: a caller is the registry role whose effective harness conversation ID equals
// the session's native ID, or the operator when no session variable is set. A Claude subagent
// shares its parent's session ID; a Codex child thread acts as the nearest spawn ancestor its
// rollout proves bound on Codex.
import { codexSessionsDir, spawnAncestor } from "../../adapters/codex/lineage.ts";
import { OPERATOR, WATCHDOG } from "../../core/address.ts";
import { resolveConversation, resolveHarness } from "../../registry/resolve.ts";
import type { Harness, Registry } from "../../registry/schema.ts";
import { type Actor, ROLE, StoreError } from "../types.ts";

/** The environment variable each harness sets to the running conversation's native ID. */
export const NATIVE_ID_VARIABLES: Readonly<Record<Harness, string>> = {
  claude: "CLAUDE_CODE_SESSION_ID",
  codex: "CODEX_THREAD_ID",
};

/** Coordination Kit's own sender writes as the watchdog, with no native ID and no worker. */
export function systemSender(actor: Actor, sender: string | null): boolean {
  return (
    sender === WATCHDOG &&
    actor.role === sender &&
    actor.nativeId === null &&
    actor.worker === undefined
  );
}

/** A plain shell's writes: the reserved operator identity. */
export const OPERATOR_ACTOR: Actor = { nativeId: null, role: OPERATOR };

/** The reserved sender of reports Coordination Kit stores itself, such as wake failure reports. */
export const WATCHDOG_ACTOR: Actor = { nativeId: null, role: WATCHDOG };

/** A session-bound caller. */
export type SessionActor = Actor & { readonly role: string; readonly nativeId: string };

/** The native ID per harness variable that is set. */
function sessionIds(env: NodeJS.ProcessEnv): Partial<Record<Harness, string>> {
  const ids: Partial<Record<Harness, string>> = {};
  for (const [harness, name] of Object.entries(NATIVE_ID_VARIABLES) as [Harness, string][]) {
    const value = env[name];
    if (value !== undefined && value !== "") {
      ids[harness] = value;
    }
  }
  return ids;
}

/** The harness and native ID of the calling session, or null for a plain shell. */
export function sessionOf(
  env: NodeJS.ProcessEnv,
): { readonly harness: Harness; readonly nativeId: string } | null {
  const entries = Object.entries(sessionIds(env)) as [Harness, string][];
  if (entries.length === 0) {
    return null;
  }
  if (entries.length > 1) {
    throw new StoreError("caller-ambiguous");
  }
  const [[harness, nativeId]] = entries as [[Harness, string]];
  return { harness, nativeId };
}

/** The roles whose conversation on their effective harness is one of `ids`. */
function boundRoles(registry: Registry, ids: Partial<Record<Harness, string>>): SessionActor[] {
  const matches: SessionActor[] = [];
  for (const role of Object.keys(registry.roles).sort()) {
    const bound = resolveConversation(registry, role);
    if (bound !== null && ids[resolveHarness(registry, role)] === bound) {
      matches.push({ nativeId: bound, role });
    }
  }
  return matches;
}

/** The binding of the nearest Codex spawn ancestor of an unbound Codex thread, else none. */
function codexAncestorRoles(
  registry: Registry,
  env: NodeJS.ProcessEnv,
  thread: string | undefined,
): SessionActor[] {
  const sessions = codexSessionsDir(env);
  if (thread === undefined || sessions === null) {
    return [];
  }
  const ancestor = spawnAncestor(
    sessions,
    thread,
    (id) => boundRoles(registry, { codex: id }).length > 0,
  );
  return ancestor === null ? [] : boundRoles(registry, { codex: ancestor });
}

/**
 * The calling session's binding, or the operator without a session. A Codex child thread acts as
 * its nearest spawn ancestor bound on Codex. Both session variables set, or a session that matches
 * several roles, is `caller-ambiguous`; a session that matches no registered role is
 * `caller-unbound`.
 */
export function identifyCaller(registry: Registry, env: NodeJS.ProcessEnv): Actor {
  const ids = sessionIds(env);
  if (Object.keys(ids).length === 0) {
    return OPERATOR_ACTOR;
  }
  if (Object.keys(ids).length > 1) {
    throw new StoreError("caller-ambiguous");
  }
  let matches = boundRoles(registry, ids);
  if (matches.length === 0) {
    matches = codexAncestorRoles(registry, env, ids.codex);
  }
  if (matches.length === 0) {
    throw new StoreError("caller-unbound");
  }
  if (matches.length > 1) {
    throw new StoreError("caller-ambiguous");
  }
  return matches[0]!;
}

/** The calling session's binding. A plain shell is `session-required`. */
export function identifySession(registry: Registry, env: NodeJS.ProcessEnv): SessionActor {
  const actor = identifyCaller(registry, env);
  if (actor.nativeId === null) {
    throw new StoreError("session-required");
  }
  return actor as SessionActor;
}

/** True for the operator: a caller without a session. */
export function isOperator(actor: Actor): boolean {
  return actor.role === OPERATOR && actor.nativeId === null && actor.worker === undefined;
}

/**
 * Check recorded attribution without binding historical actors to the live registry: the
 * operator (recorded as the operator role, or with a null role before Coordination Kit 20), or a
 * role with its native ID.
 */
export function isRecordedOperator(actor: Actor): boolean {
  if (actor.role === null || actor.role === OPERATOR) {
    return actor.nativeId === null && actor.worker === undefined;
  }
  return ROLE.test(actor.role) && actor.nativeId !== null;
}
