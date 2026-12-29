import { claudeProjectsDir, clearChain } from "../adapters/claude/lineage.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { JsonFileError } from "../core/files/durable.ts";
import { CONVERSATION_ID_PATTERN } from "../core/validate.ts";
import { LINEAGE_DEPTH, type Registry, type SessionRecord } from "../registry/schema.ts";
import { moveSession } from "../registry/sessions.ts";
import { readRegistry, RevisionConflict, updateRegistry } from "../registry/store.ts";
import { MEMORY, READ_ONLY_CLOCK, Store, type StoreContext } from "./db.ts";
import type { WakePorts } from "./messages/wake.ts";
import type { Renames } from "./renames.ts";
import { StoreError } from "./types.ts";

export interface StoreServiceContext extends StoreContext {
  /** The running CLI entry a Codex wake notice names; absent for in-process callers. */
  readonly entry?: string;
  readonly layout: Layout;
  readonly ports?: WakePorts;
}

/** The root's store. With `existingOnly`, a root without one gives an empty, read-only store. */
export function openStore(context: StoreServiceContext, existingOnly = false): Store {
  return existingOnly
    ? (Store.readLayout(context.layout) ?? Store.open(READ_ONLY_CLOCK, MEMORY))
    : Store.forLayout(context, context.layout);
}

export async function withStore<T>(
  context: StoreServiceContext,
  body: (store: Store) => T | Promise<T>,
  options: { readonly existingOnly?: boolean } = {},
): Promise<T> {
  const store = openStore(context, options.existingOnly);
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

/** `registry-conflict` for a registry that changed since it was read; any other error as it is. */
export function registryConflict(error: unknown): unknown {
  return error instanceof RevisionConflict ? new StoreError("registry-conflict") : error;
}

/**
 * The validated registry, empty without a registry file. An invalid one refuses
 * `registry-invalid` and a session of a role the configuration no longer declares
 * `registry-role-unconfigured`; a file that cannot be read is the transient `registry-unavailable`.
 *
 * When the caller is a Claude conversation no session has, and its transcripts prove it was
 * cleared, in one or more steps, from a session's conversation, that session moves to the new
 * conversation first, so the first command after /clear, whichever it is, acts as the session.
 * `cleared` names the conversation it moved from.
 */
export function registry(
  context: Pick<StoreServiceContext, "clock" | "env" | "layout">,
): Registry & { readonly cleared?: { readonly from: string } } {
  for (let attempt = 0; ; attempt++) {
    const current = readValid(context.layout);
    const conversation = context.env.CLAUDE_CODE_SESSION_ID;
    const found =
      conversation === undefined || !CONVERSATION_ID_PATTERN.test(conversation)
        ? undefined
        : clearedClaudeSession(current, claudeProjectsDir(context.env), conversation, false);
    // After a /resume of an earlier conversation, a background agent of the later one can still run commands.
    if (
      found === undefined ||
      found.chain.length === 0 ||
      found.session.clearedFrom?.includes(conversation!) === true
    ) {
      return current;
    }
    const { chain, session } = found;
    try {
      const next = updateRegistry(context.clock, context.layout, current.revision, (draft) => {
        moveSession(draft, session.name, conversation!, { field: "clearedFrom", from: chain });
      });
      return { ...next, cleared: { from: chain[0]! } };
    } catch (error) {
      if (!(error instanceof RevisionConflict) || attempt > 0) {
        throw registryConflict(error);
      }
    }
  }
}

/**
 * Move the Claude session that was launched with the conversation `from` to `to`, which a `/clear` in it
 * started. Nothing changes when no session has or had `from`, or one has or had `to`. With REOPENED, `to`
 * is what a `/resume` opened instead: a session goes back only to a conversation that it left, and only
 * when REOPENED says that the `/resume` was in that session.
 */
export function moveClearedSession(
  context: Pick<StoreServiceContext, "clock" | "layout">,
  { from, to }: { readonly from: string; readonly to: string },
  reopened?: (name: string) => boolean,
): void {
  for (let attempt = 0; ; attempt++) {
    const current = readValid(context.layout);
    const session = clearedClaudeSession(current, null, from, true)?.session;
    const has = ({ clearedFrom, conversation }: SessionRecord) =>
      conversation === to || clearedFrom?.includes(to) === true;
    if (
      session === undefined ||
      (reopened === undefined
        ? current.sessions.some(has)
        : session.conversation === to || !has(session) || !reopened(session.name))
    ) {
      return;
    }
    try {
      updateRegistry(context.clock, context.layout, current.revision, (draft) => {
        moveSession(draft, session.name, to, {
          field: "clearedFrom",
          from: [session.conversation],
        });
      });
      return;
    } catch (error) {
      if (!(error instanceof RevisionConflict) || attempt > 0) {
        throw registryConflict(error);
      }
    }
  }
}

/**
 * The Claude session that has `conversation`, else the one its transcripts prove it was cleared
 * from, in one or more /clears, with `chain`, the conversations between them, oldest first; empty
 * for the session that has it. With `history`, a conversation in a session's `clearedFrom` is that
 * session's too.
 */
export function clearedClaudeSession(
  current: Registry,
  projects: string | null,
  conversation: string,
  history: boolean,
): { readonly session: SessionRecord; readonly chain: readonly string[] } | undefined {
  const find = (id: string) =>
    current.sessions.find(
      (session) =>
        session.harness === "claude" &&
        (session.conversation === id || (history && session.clearedFrom?.includes(id) === true)),
    );
  const direct = find(conversation);
  if (direct !== undefined) {
    return { chain: [], session: direct };
  }
  const chain =
    projects === null
      ? null
      : clearChain(projects, conversation, (id) => find(id) !== undefined, LINEAGE_DEPTH);
  return chain === null ? undefined : { chain, session: find(chain[0]!)! };
}

/**
 * The renames the store's journal records, read once on first use. A store that cannot be read
 * refuses the same error on every call; an absent store has no renames.
 */
export function journalRenames(layout: Layout): () => Renames | undefined {
  let read = false;
  let renames: Renames | undefined;
  let failure: { readonly error: unknown } | undefined;
  return () => {
    if (!read) {
      read = true;
      try {
        let store: Store | null = null;
        try {
          store = Store.readLayout(layout);
          renames = store?.renames();
        } finally {
          store?.close();
        }
      } catch (error) {
        failure = { error };
      }
    }
    if (failure !== undefined) {
      throw failure.error;
    }
    return renames;
  };
}
