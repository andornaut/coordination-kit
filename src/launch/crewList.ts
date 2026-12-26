// Look up sessions and crews in a crew list, and decide what a crew check allows.
import type {
  CrewCheckEntry,
  CrewCheckReport,
  CrewEntry,
  CrewList,
  SessionEntry,
  Work,
} from "./coordination.ts";
import { Refusal } from "./refusal.ts";
import type { Selection } from "./types.ts";

/**
 * Whether the session NAME is recorded alike in BEFORE and AFTER, so that what a command planned for
 * it still holds. Other sessions can join, leave or clear meanwhile.
 */
export function sameSession(before: CrewList, after: CrewList, name: string): boolean {
  const facts = ({ codexControlSocket, sessions }: CrewList) => {
    const entry = Object.hasOwn(sessions, name) ? sessions[name] : undefined;
    // The lead changes when another session leaves, and the proof when a frontend starts.
    return entry && JSON.stringify([codexControlSocket, { ...entry, lead: 0, frontend: 0 }]);
  };
  const planned = facts(before);
  return planned !== undefined && planned === facts(after);
}

/** The entry of the session NAME, or a refusal. */
export function sessionEntry(crewList: CrewList, name: string): SessionEntry {
  if (!Object.hasOwn(crewList.sessions, name)) {
    throw new Refusal("session-unknown", `no session ${name}`, { session: name });
  }
  return crewList.sessions[name]!;
}

/** The entry of the crew ADDRESS, or a refusal. */
export function crewEntry(crewList: CrewList, address: string): CrewEntry {
  if (!Object.hasOwn(crewList.crews, address)) {
    throw new Refusal("crew-unknown", `no crew ${address}`, { crew: address });
  }
  return crewList.crews[address]!;
}

/** The crews of ADDRESS, a crew or an app, which means all its crews. A refusal when it is neither. */
function crewsAt(crewList: CrewList, address: string): CrewEntry[] {
  if (Object.hasOwn(crewList.crews, address)) {
    return [crewEntry(crewList, address)];
  }
  const crews = Object.values(crewList.crews).filter(({ app }) => app === address);
  if (!crews.length) {
    const hint = Object.hasOwn(crewList.sessions, address)
      ? `. It is a session: use --session ${address}`
      : "";
    throw new Refusal("address-unknown", `no crew or app ${address}${hint}`, { address });
  }
  return crews;
}

const selectsAll = ({ addresses, names }: Selection) => !addresses.length && !names.length;

/** The sorted names of the sessions a request selects, by default every one. */
export function selectedSessions(crewList: CrewList, selection: Selection): string[] {
  const { addresses, harness, names } = selection;
  const selected = selectsAll(selection)
    ? Object.keys(crewList.sessions)
    : [
        ...addresses.flatMap((address) =>
          crewsAt(crewList, address).flatMap(({ sessions }) => sessions),
        ),
        ...names.map((name) => sessionEntry(crewList, name).name),
      ];
  return [...new Set(selected)]
    .filter((name) => harness === undefined || crewList.sessions[name]?.harness === harness)
    .sort();
}

/** The crews a request names itself or by a session, by default every one, whatever its harness is. */
export function namedCrews(crewList: CrewList, selection: Selection): CrewEntry[] {
  if (selectsAll(selection)) {
    return Object.values(crewList.crews);
  }
  const { addresses, names } = selection;
  return [
    ...new Set([
      ...addresses.flatMap((address) => crewsAt(crewList, address)),
      ...names.map((name) => crewEntry(crewList, sessionEntry(crewList, name).crew)),
    ]),
  ];
}

/** The named crews, and with a harness only those that have a session of it. */
export function selectedCrews(crewList: CrewList, selection: Selection): CrewEntry[] {
  const { harness } = selection;
  return namedCrews(crewList, selection).filter(
    ({ sessions }) =>
      harness === undefined ||
      sessions.some((name) => crewList.sessions[name]?.harness === harness),
  );
}

/** The items of session NAME in a crew check, which must precede the session's start. */
export function workOf({ sessions }: Pick<CrewCheckReport, "sessions">, name: string): Work {
  const { items = [], lost = [] } = sessions.find((session) => session.name === name) ?? {};
  return { items, lost };
}

/**
 * How a session launches by its ENTRY of the crew check: whether to create its conversation, or why
 * it cannot launch. FRESH is whether `start` chose the conversation just now.
 */
export function launchDecision(
  entry: CrewCheckEntry | undefined,
  { conversation, harness, name }: SessionEntry,
  fresh: boolean,
): { create: boolean } | { reason: string } {
  if (entry?.conversation !== conversation || entry.harness !== harness) {
    return { reason: "The crew check does not list the session" };
  }
  if (entry.socket === false) {
    return { reason: "The Codex control socket does not answer" };
  }
  if (harness === "codex" && entry.exists === false) {
    return {
      reason:
        `Codex has no conversation ${conversation}. ` +
        `Run crew leave ${name}, then crew start to create another session`,
    };
  }
  // Vibe proves a conversation only while its frontend runs, so an unknown one resumes. Pi resumes or
  // creates one by the same option, and Pi Roam's server reports a missing one when it is observed.
  if (entry.exists === null && (harness === "claude" || harness === "codex")) {
    return { reason: `Whether conversation ${conversation} exists is unknown` };
  }
  return { create: harness !== "codex" && (fresh || entry.exists === false) };
}
