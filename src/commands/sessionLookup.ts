// Which session a key in a report means. Reports and stored records name a session by its key in
// the registry; texts show its role and harness.
import { type SessionIdentity, sessionLabel } from "../core/address.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import type { SessionRecord } from "../registry/schema.ts";
import { readRegistry } from "../registry/store.ts";

/** The session that has the key NAME at ROOT, by default the root of the command. */
export type SessionLookup = (name: string, root?: string | null) => SessionIdentity | undefined;

/** A lookup that reads the registry of each root once, and finds nothing in an unreadable one. */
export function sessionLookup(root: string): SessionLookup {
  const read = new Map<string, readonly SessionRecord[]>();
  const sessionsOf = (at: string): readonly SessionRecord[] => {
    try {
      return readRegistry(loadLayout(at)).sessions;
    } catch {
      return [];
    }
  };
  return (name, at) => {
    const from = at ?? root;
    const sessions = read.get(from) ?? sessionsOf(from);
    read.set(from, sessions);
    return sessions.find((session) => session.name === name);
  };
}

/** The session NAME as texts show it: a session that left is its key, all that records hold. */
export function shownSession(find: SessionLookup, name: string, root?: string | null): string {
  const session = find(name, root);
  return session === undefined ? name : sessionLabel(session);
}
