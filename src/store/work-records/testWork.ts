// Take work in tests as a session named after the actor's role.
import type { Store } from "../db.ts";
import type { Actor, WorkRef } from "../types.ts";
import { takeWork } from "./work.ts";

/** Take an item nobody has as the actor, which starts it. */
export function takeAs(
  store: Store,
  actor: Actor,
  input: { readonly owner: string; readonly parent: WorkRef | null; readonly ref: WorkRef },
) {
  return takeWork(store, actor, {
    ...input,
    holder: null,
    session: {
      conversation: actor.conversation ?? "00000000-0000-4000-8000-000000000000",
      harness: "claude",
      name: actor.address!,
    },
  });
}
