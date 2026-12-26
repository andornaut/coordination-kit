// Take a role's messages in tests as its only running session.
import type { Store } from "../db.ts";
import type { SessionActor } from "../sessions/identity.ts";
import type { Actor } from "../types.ts";
import { takeMessages } from "./messages.ts";

/** Take every message offered to `actor` as session `session` (its role's base by default). */
export function takeAll(store: Store, actor: Actor, session = actor.address!) {
  const caller = { ...actor, session } as SessionActor;
  return takeMessages(store, caller, {
    running: new Map([[session, true]]),
    sessions: () => [session],
  });
}
