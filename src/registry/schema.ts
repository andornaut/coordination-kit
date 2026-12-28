// The registry, schema 3: the sessions of every role of the root; a role's first is its lead. A
// session is a harness and a conversation ID with a name unique in the root. The first session of a
// role is its lead. A record never proves that a session runs.
import { ADDRESS_PATTERN, RESERVED_ADDRESSES, roleOf, SLUG } from "../core/address.ts";
import { roleAddresses, type WorkspaceConfig } from "../core/configuration/layout.ts";
import {
  checkArray,
  checkEnum,
  checkInteger,
  checkObject,
  checkString,
  CONVERSATION_ID_PATTERN,
  Issues,
} from "../core/validate.ts";

export const HARNESSES = ["claude", "codex", "pi", "pi-roam", "vibe"] as const;
export type Harness = (typeof HARNESSES)[number];

/**
 * The most /clear steps followed from a launch conversation to a recorded one, and the most
 * predecessors a session records.
 */
export const LINEAGE_DEPTH = 16;

/** A session name: a role's base, else `BASE-HARNESS` when that is taken. */
export const SESSION_NAME_PATTERN = new RegExp(`^${SLUG}$`);

/**
 * Who wrote an event. `address` and `conversation` come from the registry fence for CLI writers, or
 * are null for import and maintenance. `worker` is the caller's unverified attribution.
 */
export interface Actor {
  readonly address: string | null;
  readonly conversation: string | null;
  readonly worker?: string;
}

export interface SessionRecord {
  readonly name: string;
  /** The address: `PROJECT` for a project's only role, else `PROJECT/ROLE`, or a task of either. */
  readonly address: string;
  readonly harness: Harness;
  readonly conversation: string;
  readonly joinedAt: string;
  /**
   * The conversations a session was cleared from by proven rebinds (Claude /clear, Vibe clear,
   * Pi /new), oldest first, at most LINEAGE_DEPTH. Absent means none.
   */
  readonly clearedFrom?: readonly string[];
  /** Proven Codex reset predecessors, oldest first, at most LINEAGE_DEPTH. */
  readonly codexResetFrom?: readonly string[];
  /** When the Vibe start hook first ran for this session. Absent until then. */
  readonly hookedAt?: string;
}

export interface Registry {
  readonly schema: 3;
  readonly revision: number;
  readonly updatedAt: string;
  /** Every session of the root, in joining order, except that a role's lead comes first in it. */
  readonly sessions: readonly SessionRecord[];
}

/** A registry as a mutate callback sees it: a private deep copy it may change in place. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] extends object ? Mutable<T[K]> : T[K] };
export type RegistryDraft = Mutable<Registry>;

const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

function checkTimestamp(issues: Issues, at: string, value: unknown): void {
  if (checkString(issues, at, ISO_UTC_PATTERN, value) && Number.isNaN(Date.parse(value))) {
    issues.add(at, "must be a valid UTC timestamp");
  }
}

function checkSession(issues: Issues, at: string, value: unknown): value is SessionRecord {
  const shape = {
    optional: ["clearedFrom", "codexResetFrom", "hookedAt"],
    required: ["name", "address", "harness", "conversation", "joinedAt"],
  };
  if (!checkObject(issues, at, shape, value)) {
    return false;
  }
  checkString(issues, `${at}/name`, SESSION_NAME_PATTERN, value.name);
  if (checkString(issues, `${at}/address`, ADDRESS_PATTERN, value.address)) {
    if (RESERVED_ADDRESSES.includes(value.address)) {
      issues.add(`${at}/address`, "is reserved for Coordination Kit");
    }
  }
  checkEnum(issues, `${at}/harness`, HARNESSES, value.harness);
  checkString(issues, `${at}/conversation`, CONVERSATION_ID_PATTERN, value.conversation);
  checkTimestamp(issues, `${at}/joinedAt`, value.joinedAt);
  if (value.hookedAt !== undefined) {
    checkTimestamp(issues, `${at}/hookedAt`, value.hookedAt);
    if (value.harness !== "vibe") {
      issues.add(`${at}/hookedAt`, "is only for a Vibe session");
    }
  }
  for (const field of ["clearedFrom", "codexResetFrom"] as const) {
    const chain = value[field];
    if (chain !== undefined && checkArray(issues, `${at}/${field}`, { unique: true }, chain)) {
      if (chain.length > LINEAGE_DEPTH) {
        issues.add(`${at}/${field}`, `must hold at most ${LINEAGE_DEPTH} entries`);
      }
      chain.forEach((id, index) =>
        checkString(issues, `${at}/${field}/${index}`, CONVERSATION_ID_PATTERN, id),
      );
    }
  }
  return true;
}

function checkStructure(issues: Issues, value: unknown): value is Registry {
  const shape = { required: ["schema", "revision", "updatedAt", "sessions"] };
  if (!checkObject(issues, "", shape, value)) {
    return false;
  }
  if (value.schema !== 3) {
    issues.add("/schema", "must be 3");
  }
  checkInteger(issues, "/revision", { min: 0 }, value.revision);
  checkTimestamp(issues, "/updatedAt", value.updatedAt);
  if (checkArray(issues, "/sessions", {}, value.sessions)) {
    const names = new Set<string>();
    const conversations = new Set<string>();
    const places = new Set<string>();
    value.sessions.forEach((session, index) => {
      const at = `/sessions/${index}`;
      if (!checkSession(issues, at, session)) {
        return;
      }
      if (names.has(session.name)) {
        issues.add(`${at}/name`, `${session.name} names another session`);
      }
      names.add(session.name);
      const key = `${session.harness}:${session.conversation}`;
      if (conversations.has(key)) {
        issues.add(`${at}/conversation`, "is the conversation of another session");
      }
      conversations.add(key);
      const place = `${session.address} ${session.harness}`;
      if (places.has(place)) {
        issues.add(`${at}/harness`, `${session.address} has another ${session.harness} session`);
      }
      places.add(place);
    });
  }
  return issues.list.length === 0;
}

/** Check each session's role against the workspace configuration. */
function checkAgainstConfig(issues: Issues, config: WorkspaceConfig, registry: Registry): void {
  const keys = new Set(roleAddresses(config));
  registry.sessions.forEach((session, index) => {
    if (!keys.has(roleOf(session.address))) {
      issues.add(`/sessions/${index}/address`, "is not a configured role");
    }
  });
}

/** Validate a schema 3 registry and check its roles against `config` when supplied. */
export function validateRegistry(config: WorkspaceConfig | undefined, value: unknown): Registry {
  const issues = new Issues();
  if (checkStructure(issues, value) && config !== undefined) {
    checkAgainstConfig(issues, config, value);
  }
  issues.throwIfAny("registry.json");
  return value as Registry;
}
