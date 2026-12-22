// `session.started` records a session's startup or resume.
import type { Harness } from "../../registry/schema.ts";
import type { Store } from "../db.ts";
import type { Actor, StoredEvent } from "../types.ts";

export function recordSession(
  store: Store,
  actor: Actor & { readonly crew: string; readonly conversation: string },
  input: {
    readonly key: string;
    readonly harness: Harness;
    readonly session: string;
    readonly version: string;
    /** The conversation this session moved from, after /clear or a Codex reset. */
    readonly replaced?: string;
  },
): StoredEvent {
  return store.append({
    actor,
    key: `session.started:${input.key}`,
    kind: "session.started",
    payload: {
      conversation: actor.conversation,
      harness: input.harness,
      ...(input.replaced === undefined ? {} : { replaced: input.replaced }),
      crew: actor.crew,
      session: input.session,
      version: input.version,
    },
  }).event;
}
