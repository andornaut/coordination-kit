// `session.started` records a session's startup or resume, beside the registry write of a session.
import type { Harness, Registry, RegistryDraft } from "../../registry/schema.ts";
import { updateRegistry } from "../../registry/store.ts";
import { registryConflict, type StoreServiceContext } from "../context.ts";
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

/** Write the registry, refusing `registry-conflict` when it changed since `crews` was read. */
export function writeRegistry(
  context: StoreServiceContext,
  crews: Registry,
  mutate: (draft: RegistryDraft) => void,
): Registry {
  try {
    return updateRegistry(context.clock, context.layout, crews.revision, mutate);
  } catch (error) {
    throw registryConflict(error);
  }
}
