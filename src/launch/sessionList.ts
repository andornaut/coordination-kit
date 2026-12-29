// Look up sessions and roles in a session list, and decide what a session check allows.
import { type ControlSocket, unansweredSocket } from "../adapters/shared/endpoints.ts";
import { isOneOff, sessionArgs, unknownAddress, unknownSession } from "../core/address.ts";
import type {
  RoleEntry,
  SessionCheckEntry,
  SessionCheckReport,
  SessionEntry,
  SessionList,
  Work,
} from "./coordination.ts";
import { Refusal } from "./refusal.ts";
import type { Selection } from "./types.ts";

/**
 * Whether the session NAME is recorded alike in BEFORE and AFTER, so that what a command planned
 * for it still holds. Other sessions can join, leave or clear meanwhile.
 */
export function sameSession(before: SessionList, after: SessionList, name: string): boolean {
  const facts = ({ codexControlSocket, sessions }: SessionList) => {
    const entry = Object.hasOwn(sessions, name) ? sessions[name] : undefined;
    // The lead changes when another session is removed, and the proof when a frontend starts.
    return entry && JSON.stringify([codexControlSocket, { ...entry, lead: 0, frontend: 0 }]);
  };
  const planned = facts(before);
  return planned !== undefined && planned === facts(after);
}

/** The path of the Codex control socket, or a refusal. */
export function codexSocket({
  codexControlSocket: socket,
}: Pick<SessionList, "codexControlSocket">): string {
  if (typeof socket !== "string") {
    throw new Refusal("codex-control-socket-invalid", socket.reason);
  }
  return socket;
}

/** The entry of the session NAME, or a refusal. */
export function sessionEntry(sessionList: SessionList, name: string): SessionEntry {
  if (!Object.hasOwn(sessionList.sessions, name)) {
    throw new Refusal("session-unknown", unknownSession(name));
  }
  return sessionList.sessions[name]!;
}

/** The refusal of ADDRESS, which names no role. */
function noRole({ roles }: SessionList, address: string): Refusal {
  return new Refusal("address-unknown", unknownAddress(address, Object.keys(roles)));
}

/** The entry of the role ADDRESS, or a refusal. */
export function roleEntry(sessionList: SessionList, address: string): RoleEntry {
  if (!Object.hasOwn(sessionList.roles, address)) {
    throw noRole(sessionList, address);
  }
  return sessionList.roles[address]!;
}

/**
 * The roles of ADDRESS: a role, a one-off session or a project, which means all its roles and no one-off session. A
 * refusal when it is none of them.
 */
function rolesAt(sessionList: SessionList, address: string): RoleEntry[] {
  if (Object.hasOwn(sessionList.roles, address)) {
    return [roleEntry(sessionList, address)];
  }
  const roles = Object.values(sessionList.roles).filter(
    (role) => role.project === address && !isOneOff(role.address),
  );
  if (!roles.length) {
    throw noRole(sessionList, address);
  }
  return roles;
}

const selectsAll = ({ addresses, names }: Selection) => !addresses.length && !names.length;

/** The sorted names of the sessions a request selects, by default every one. */
export function selectedSessions(sessionList: SessionList, selection: Selection): string[] {
  const { addresses, harness, names } = selection;
  const selected = selectsAll(selection)
    ? Object.keys(sessionList.sessions)
    : [
        ...addresses.flatMap((address) =>
          rolesAt(sessionList, address).flatMap(({ sessions }) => sessions),
        ),
        ...names.map((name) => sessionEntry(sessionList, name).name),
      ];
  return [...new Set(selected)]
    .filter((name) => harness === undefined || sessionList.sessions[name]?.harness === harness)
    .sort();
}

/**
 * The roles a request names itself or by a session, by default every one, whatever its harness is.
 */
export function namedRoles(sessionList: SessionList, selection: Selection): RoleEntry[] {
  if (selectsAll(selection)) {
    return Object.values(sessionList.roles);
  }
  const { addresses, names } = selection;
  return [
    ...new Set([
      ...addresses.flatMap((address) => rolesAt(sessionList, address)),
      ...names.map((name) => roleEntry(sessionList, sessionEntry(sessionList, name).address)),
    ]),
  ];
}

/** The named roles, and with a harness only those that have a session of it. */
export function selectedRoles(sessionList: SessionList, selection: Selection): RoleEntry[] {
  const { harness } = selection;
  return namedRoles(sessionList, selection).filter(
    ({ sessions }) =>
      harness === undefined ||
      sessions.some((name) => sessionList.sessions[name]?.harness === harness),
  );
}

/** The items of session NAME in a session check, which must precede the session's start. */
export function workOf({ sessions }: SessionCheckReport, name: string): Work {
  const { items = [], lost = [] } = sessions.find((session) => session.name === name) ?? {};
  return { items, lost };
}

/**
 * How a session launches by its ENTRY of the session check: whether to create its conversation, or
 * why it cannot launch. FRESH is whether `start` chose the conversation just now, and SOCKET the
 * Codex control socket.
 */
export function launchDecision(
  entry: SessionCheckEntry | undefined,
  { address, conversation, harness }: SessionEntry,
  fresh: boolean,
  socket: ControlSocket,
): { create: boolean } | { reason: string } {
  if (entry?.conversation !== conversation || entry.harness !== harness) {
    return { reason: "The session check does not list the session" };
  }
  if (entry.socket === false) {
    const reason = unansweredSocket(socket);
    return { reason: `${reason[0]!.toUpperCase()}${reason.slice(1)}` };
  }
  if (harness === "codex" && entry.exists === false) {
    return {
      reason:
        `Codex has no conversation ${conversation}. ` +
        `Run session remove ${sessionArgs({ address, harness })}, then session start to create another session`,
    };
  }
  // Vibe's then resumes. Pi resumes or creates one by the same option, and Pi Roam's server reports a
  // missing one when it is observed.
  if (entry.exists === null && (harness === "claude" || harness === "codex")) {
    return { reason: `Whether conversation ${conversation} exists is unknown` };
  }
  return { create: harness !== "codex" && (fresh || entry.exists === false) };
}
