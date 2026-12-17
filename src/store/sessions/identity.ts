// The writer fence: a caller is the registry role whose effective harness conversation ID equals
// the caller's native ID. An opt-in proof port can bind a Codex child from its environment
// beneath an exact registered parent. `--worker` is attribution only.
import { OPERATOR, WATCHDOG } from "../../core/address.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { CONVERSATION_ID_PATTERN } from "../../core/validate.ts";
import { resolveConversation, resolveHarness } from "../../registry/resolve.ts";
import type { Harness, Registry } from "../../registry/schema.ts";
import { type Actor, ROLE, StoreError } from "../types.ts";

/** The environment variable each harness sets to the running conversation's native ID. */
export const NATIVE_ID_VARIABLES: Readonly<Record<Harness, string>> = {
  claude: "CLAUDE_CODE_SESSION_ID",
  codex: "CODEX_THREAD_ID",
};

/** The runner's role in the registry, the sender of every message the kit stores for it. */
export const DELIVERY_KIT_ROLE = "delivery-kit";
export const DELIVERY_KIT_ACTOR: Actor = { nativeId: null, role: DELIVERY_KIT_ROLE };

/**
 * The reserved sender of reports Coordination Kit stores itself, such as wake failure reports.
 * It is never a registry role, so no conversation can write as it.
 */
export const COORDINATION_STORE_ROLE = "coordination-store";
export const COORDINATION_STORE_ACTOR: Actor = { nativeId: null, role: COORDINATION_STORE_ROLE };

/** A system sender writes with its reserved role, no native ID and no worker. */
export function systemSender(actor: Actor, sender: string | null): boolean {
  return (
    (sender === DELIVERY_KIT_ROLE || sender === COORDINATION_STORE_ROLE) &&
    actor.role === sender &&
    actor.nativeId === null &&
    actor.worker === undefined
  );
}

const WORKER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256 = /^[0-9a-f]{64}$/;

export interface VerifiedWorkerCaller {
  readonly parentRole: string;
  readonly parentNativeId: string;
  readonly workerNativeId: string;
  readonly registryRevision: number;
  readonly evidenceSha256: string;
}

/** A trusted, synchronous proof source supplied by the coordination authority. */
type WorkerProof = (nativeId: string) => VerifiedWorkerCaller | null;

/** Require the exact active Codex parent and an unambiguous worker outside registered roles. */
export function matchesVerifiedWorker(
  registry: Registry,
  nativeId: string,
  proof: VerifiedWorkerCaller,
): boolean {
  const parent = Object.hasOwn(registry.roles, proof.parentRole)
    ? registry.roles[proof.parentRole]
    : undefined;
  if (
    parent === undefined ||
    parent.ownership !== "active" ||
    parent.phase === "held" ||
    parent.phase === "source-held" ||
    proof.registryRevision !== registry.revision ||
    !SHA256.test(proof.evidenceSha256) ||
    nativeId !== proof.workerNativeId ||
    !isCanonicalUuid(nativeId) ||
    !isCanonicalUuid(proof.parentNativeId) ||
    resolveHarness(registry, proof.parentRole) !== "codex" ||
    resolveConversation(registry, proof.parentRole) !== proof.parentNativeId
  ) {
    return false;
  }
  const bindings = Object.keys(registry.roles)
    .filter((role) => resolveHarness(registry, role) === "codex")
    .map((role) => resolveConversation(registry, role));
  return (
    !bindings.includes(nativeId) &&
    bindings.filter((id) => id === proof.parentNativeId).length === 1
  );
}

export interface CallerOptions {
  /** An explicit native ID, used instead of the harness environment variable. */
  readonly nativeId?: string;
  /** Unverified worker attribution, recorded beside the role. */
  readonly worker?: string;
}

/**
 * Match a registered caller or a Codex child proved by the opt-in port. Explicit IDs select
 * registered callers only. More than one effective match is ambiguous.
 */
export function resolveCaller(
  registry: Registry,
  env: NodeJS.ProcessEnv,
  options: CallerOptions = {},
  workerProof?: WorkerProof,
): Actor & { readonly role: string; readonly nativeId: string } {
  if (options.worker !== undefined && !WORKER.test(options.worker)) {
    throw new StoreError("invalid-worker");
  }
  if (options.nativeId !== undefined && !CONVERSATION_ID_PATTERN.test(options.nativeId)) {
    throw new StoreError("invalid-native-id");
  }
  const variables = Object.values(NATIVE_ID_VARIABLES).filter((name) => env[name]);
  if (options.nativeId === undefined && variables.length === 0) {
    throw new StoreError("caller-unidentified");
  }
  const matches: { role: string; nativeId: string }[] = [];
  for (const role of Object.keys(registry.roles).sort()) {
    const bound = resolveConversation(registry, role);
    const claimed = options.nativeId ?? env[NATIVE_ID_VARIABLES[resolveHarness(registry, role)]];
    if (bound !== null && claimed !== undefined && claimed === bound) {
      matches.push({ nativeId: bound, role });
    }
  }
  if (
    workerProof !== undefined &&
    options.nativeId === undefined &&
    !matches.some(({ role }) => resolveHarness(registry, role) === "codex")
  ) {
    const child = env[NATIVE_ID_VARIABLES.codex];
    if (isCanonicalUuid(child)) {
      const proof = workerProof(child);
      if (proof != null && matchesVerifiedWorker(registry, child, proof)) {
        matches.push({ nativeId: child, role: proof.parentRole });
      }
    }
  }
  if (matches.length === 0) {
    throw new StoreError("caller-unbound");
  }
  if (matches.length > 1) {
    throw new StoreError("caller-ambiguous");
  }
  const [{ nativeId, role }] = matches as [{ role: string; nativeId: string }];
  return { nativeId, role, ...(options.worker === undefined ? {} : { worker: options.worker }) };
}

/** Attribute operator actions when a registered caller can be resolved. */
export function resolveOperator(
  registry: Registry,
  env: NodeJS.ProcessEnv,
  options: CallerOptions = {},
): Actor {
  try {
    return resolveCaller(registry, env, options);
  } catch (error) {
    if (
      options.nativeId === undefined &&
      options.worker === undefined &&
      error instanceof StoreError &&
      ["caller-unidentified", "caller-unbound", "caller-ambiguous"].includes(error.code)
    ) {
      return { nativeId: null, role: null };
    }
    throw error;
  }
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

/**
 * The calling session's binding, or the operator without a session. A session that matches no
 * registered role is `caller-unbound`; one that matches several is `caller-ambiguous`.
 */
export function identifyCaller(registry: Registry, env: NodeJS.ProcessEnv): Actor {
  const ids = sessionIds(env);
  if (Object.keys(ids).length === 0) {
    return OPERATOR_ACTOR;
  }
  const matches: SessionActor[] = [];
  for (const role of Object.keys(registry.roles).sort()) {
    const bound = resolveConversation(registry, role);
    if (bound !== null && ids[resolveHarness(registry, role)] === bound) {
      matches.push({ nativeId: bound, role });
    }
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
