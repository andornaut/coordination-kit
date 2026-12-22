import { existsSync } from "node:fs";

import { claudeProjectsDir, clearPredecessor } from "../adapters/claude/lineage.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { JsonFileError } from "../core/files/durable.ts";
import { CONVERSATION_ID_PATTERN } from "../core/validate.ts";
import { sessionWithConversation, setLineage } from "../registry/crews.ts";
import type { Registry } from "../registry/schema.ts";
import { readRegistry, RevisionConflict, updateRegistry } from "../registry/store.ts";
import { MEMORY, READ_ONLY_CLOCK, Store, type StoreContext } from "./db.ts";
import { returnSessionMessage } from "./messages/messages.ts";
import type { WakePorts } from "./messages/wake.ts";
import type { Renames } from "./renames.ts";
import { StoreError } from "./types.ts";

export interface StoreServiceContext extends StoreContext {
  /** The running CLI entry a Codex wake notice names; absent for in-process callers. */
  readonly entry?: string;
  readonly layout: Layout;
  readonly ports?: WakePorts;
}

export async function withStore<T>(
  context: StoreServiceContext,
  body: (store: Store) => T | Promise<T>,
  options: { readonly existingOnly?: boolean } = {},
): Promise<T> {
  const store =
    options.existingOnly === true
      ? (Store.readLayout(context, context.layout) ?? Store.open(READ_ONLY_CLOCK, MEMORY))
      : Store.forLayout(context, context.layout);
  try {
    return await body(store);
  } finally {
    store.close();
  }
}

function readValid(layout: Layout): Registry {
  try {
    return readRegistry(layout);
  } catch (error) {
    if (error instanceof JsonFileError) {
      throw new StoreError("registry-unavailable");
    }
    throw error;
  }
}

/**
 * The validated registry, empty without a registry file. An invalid one refuses
 * `registry-invalid` and a session of a crew the configuration no longer declares
 * `registry-crew-unconfigured`; a file that cannot be read is the transient `registry-unavailable`.
 *
 * When the caller is a Claude conversation no session has, and its transcript proves it was cleared
 * from a session's conversation, that session moves to the new conversation first, so the first
 * command after /clear, whichever it is, acts as the session. `cleared` names the conversation it
 * moved from.
 */
export function registry(
  context: Pick<StoreServiceContext, "clock" | "env" | "layout">,
): Registry & { readonly cleared?: { readonly from: string } } {
  for (let attempt = 0; ; attempt++) {
    const current = readValid(context.layout);
    const moved = clearedSession(context.env, current);
    if (moved === undefined) {
      return current;
    }
    try {
      // The returned message is recorded first, so a crash before the registry write repeats it.
      const store = Store.forLayout(context, context.layout);
      try {
        returnSessionMessage(store, moved.name, moved.conversation);
      } finally {
        store.close();
      }
      const next = updateRegistry(context.clock, context.layout, current.revision, (draft) => {
        const record = draft.sessions.find(({ name }) => name === moved.name)!;
        record.conversation = moved.conversation;
        const earlier = (record.clearedFrom ?? []).filter(
          (id) => id !== moved.from && id !== moved.conversation,
        );
        setLineage(record, "clearedFrom", [...earlier, moved.from]);
      });
      return { ...next, cleared: { from: moved.from } };
    } catch (error) {
      if (!(error instanceof RevisionConflict) || attempt > 0) {
        throw error instanceof RevisionConflict ? new StoreError("registry-conflict") : error;
      }
    }
  }
}

/**
 * The Claude session the calling conversation was cleared from, with that new conversation, when
 * no session has the calling conversation and its transcript proves the /clear.
 */
function clearedSession(env: NodeJS.ProcessEnv, current: Registry) {
  const conversation = env.CLAUDE_CODE_SESSION_ID;
  const projects = claudeProjectsDir(env);
  if (
    conversation === undefined ||
    !CONVERSATION_ID_PATTERN.test(conversation) ||
    projects === null ||
    sessionWithConversation(current, "claude", conversation) !== undefined
  ) {
    return undefined;
  }
  const from = clearPredecessor(projects, conversation);
  const record = from === null ? undefined : sessionWithConversation(current, "claude", from);
  return record === undefined || from === null
    ? undefined
    : { conversation, from, name: record.name };
}

/**
 * The renames the store's journal records, read once on first use. A store that cannot be read
 * records none.
 */
export function journalRenames(env: NodeJS.ProcessEnv, layout: Layout): () => Renames | undefined {
  let read = false;
  let renames: Renames | undefined;
  return () => {
    if (!read) {
      read = true;
      let store: Store | null = null;
      try {
        store = Store.readLayout({ env }, layout);
        renames = store?.renames();
      } catch {
        renames = undefined;
      } finally {
        store?.close();
      }
    }
    return renames;
  };
}

/** The registry, or undefined when none has been created yet. */
export function optionalRegistry(context: StoreServiceContext): Registry | undefined {
  return existsSync(context.layout.registryFile) ? registry(context) : undefined;
}
