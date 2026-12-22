// `crew join` adds the calling session to a crew, or resumes its membership, and records its
// session start; `crew leave` removes a session. Identity comes from the registry: a session is a
// harness and a conversation ID in one crew.
import { randomUUID } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";

import { verifyResetThread } from "../../adapters/codex/rebind.ts";
import {
  MistralHookError,
  mistralSessionEnd,
  withMistralStart,
} from "../../adapters/mistral/session.ts";
import type { Frontend } from "../../adapters/shared/process.ts";
import { sessionWakeFiles } from "../../adapters/shared/wakeFile.ts";
import { readWakeServerStatus } from "../../adapters/shared/wakeServer.ts";
import { isIgnored, systemGit } from "../../core/git.ts";
import { CONVERSATION_ID_PATTERN } from "../../core/validate.ts";
import { codexNativeDirectory, crewWorkingDirectory } from "../../registry/crewDirectory.ts";
import {
  crewLead,
  moveSession,
  nextSessionName,
  sessionNamed,
  sessionWithConversation,
} from "../../registry/crews.ts";
import {
  type Harness,
  HARNESSES,
  type Registry,
  type RegistryDraft,
  type SessionRecord,
} from "../../registry/schema.ts";
import { updateRegistry } from "../../registry/store.ts";
import { registeredRecipient } from "../addresses.ts";
import { registry, registryConflict, type StoreServiceContext, withStore } from "../context.ts";
import type { Store } from "../db.ts";
import { holdsCrew } from "../decisions/questions.ts";
import { type CrewState, crewState, takeInbox } from "../messages/messages.ts";
import { wakeContext, wakeRecipient } from "../messages/wake.ts";
import { ReasonedStoreError, StoreError } from "../types.ts";
import { sessionWork } from "../work-records/work.ts";
import {
  identifyCaller,
  isOperator,
  rootCaller,
  type SessionActor,
  sessionOf,
} from "./identity.ts";
import { connectCodex, knownToRun, sessionStates } from "./running.ts";
import { recordSession } from "./sessions.ts";

/** A session as `crew join` prints it. */
export interface SessionView {
  readonly name: string;
  readonly harness: Harness;
  readonly conversation: string;
  readonly lead: boolean;
  readonly joinedAt: string;
}

/** What `crew join` prints. */
export interface JoinOutput {
  readonly schema: 1;
  /** False when the membership already existed. */
  readonly joined: boolean;
  readonly crew: string;
  readonly session: SessionView;
  readonly items: readonly string[];
  /** The items another session took from this one since its last start and still has. */
  readonly lost: readonly { readonly item: string; readonly session: string }[];
  readonly counts: { readonly inbox: number; readonly questions: number; readonly holds: number };
  /** Present when this join moved a Claude or Mistral session to its cleared conversation. */
  readonly cleared?: { readonly from: string };
  /** The next command: read the inbox, else answer the questions, else show the first item. */
  readonly next: string | null;
}

/** What `crew leave` prints. */
export interface LeaveOutput {
  readonly schema: 1;
  readonly session: string;
  readonly crew: string;
  /** The crew's lead afterwards, or null. */
  readonly lead: string | null;
}

type Session = NonNullable<ReturnType<typeof sessionOf>>;

export function sessionView(crews: Registry, session: SessionRecord): SessionView {
  return {
    conversation: session.conversation,
    harness: session.harness,
    joinedAt: session.joinedAt,
    lead: crewLead(crews, session.crew)?.name === session.name,
    name: session.name,
  };
}

/** Write the registry, refusing `registry-conflict` when it changed since `crews` was read. */
function writeRegistry(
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

/** The calling session's record, or undefined when it is not registered. */
function callerSession(
  context: StoreServiceContext,
  crews: Registry,
  session: Session,
): SessionRecord | undefined {
  try {
    const actor = identifyCaller(crews, context.env, context.layout, session) as SessionActor;
    return sessionNamed(crews, actor.session);
  } catch (error) {
    if (error instanceof StoreError && error.code === "caller-unbound") {
      return undefined;
    }
    throw error;
  }
}

/** A conversation belongs to one session: refuse one registered in another crew. */
function refuseOtherCrew(existing: SessionRecord | undefined, crew: string | null): void {
  if (existing !== undefined && crew !== null && existing.crew !== crew) {
    throw new ReasonedStoreError("session-in-crew", existing.crew);
  }
}

/**
 * Append a new session of `crew` for `harness` and `conversation`. Other sessions may have joined
 * since the registry was read, so only one with the same conversation is `registry-conflict`.
 */
function addSession(
  context: StoreServiceContext,
  crew: string,
  harness: Harness,
  conversation: string,
): { readonly next: Registry; readonly name: string } {
  let name = "";
  const next = updateRegistry(context.clock, context.layout, null, (draft) => {
    if (sessionWithConversation(draft as Registry, harness, conversation) !== undefined) {
      throw new StoreError("registry-conflict");
    }
    name = nextSessionName(draft as Registry, context.layout.config, crew);
    draft.sessions.push({
      conversation,
      crew,
      harness,
      joinedAt: context.clock().toISOString(),
      name,
    });
  });
  return { name, next };
}

/** Resolve a hook's exact configured crew and ensure marker state stays in ignored storage. */
function mistralHookCrew(context: StoreServiceContext, address: string): string {
  if (context.env.VIBE_SESSION === "1") {
    throw new StoreError("caller-unbound");
  }
  const crew = registeredRecipient(context.layout, address, "crew-unconfigured");
  if (crew !== address) {
    throw new StoreError("crew-unconfigured");
  }
  if (!isIgnored(systemGit(context.env), context.layout.root, ".coordination-kit/")) {
    throw new StoreError("state-not-ignored");
  }
  return crew;
}

/**
 * `crew join CREW --mistral-hook`: join from the Mistral start hook. A `clear` start moves the
 * session whose conversation the previous marker names; any other unregistered clear is
 * `caller-unbound`.
 */
export async function storeMistralJoin(
  context: StoreServiceContext,
  request: Parameters<typeof storeJoin>[1] & { readonly address: string },
  raw: unknown,
): Promise<JoinOutput> {
  const crew = mistralHookCrew(context, request.address);
  try {
    return await withMistralStart(context.layout, crew, raw, async (marker, previous, source) => {
      const crews = registry(context);
      const current = sessionWithConversation(crews, "mistral", marker.conversation);
      const prior =
        source === "clear" && previous !== null && previous.conversation !== marker.conversation
          ? sessionWithConversation(crews, "mistral", previous.conversation)
          : undefined;
      if (source === "clear" && current === undefined && prior?.crew !== crew) {
        throw new StoreError("caller-unbound");
      }
      return storeJoin(
        context,
        {
          ...request,
          mistralHook: true,
          ...(prior === undefined ? {} : { mistralPrevious: prior.name }),
        },
        sessionOf(context.env, context.layout, marker),
      );
    });
  } catch (error) {
    throw hookRefusal(error);
  }
}

/** A Mistral hook's error as the refusal of its code; any other error as it is. */
function hookRefusal(error: unknown): unknown {
  return error instanceof MistralHookError ? new StoreError(error.code) : error;
}

/** `session end CREW`: the Mistral end hook. */
export function storeMistralEnd(context: StoreServiceContext, address: string, raw: unknown) {
  try {
    return mistralSessionEnd(context.layout, mistralHookCrew(context, address), raw);
  } catch (error) {
    throw hookRefusal(error);
  }
}

/**
 * Add the calling session to the crew `address` names, or resume its membership without an
 * address, then record its session start. A plain shell is `session-required`.
 *
 * - A registered session resumes (`joined` false). An address of another crew is `session-in-crew`.
 *   A Claude session cleared from a session's conversation is that session from its first command
 *   (see `registry`); when that command is this join, the output has `cleared`.
 * - A Mistral clear start moves the session the previous marker names, with `cleared`.
 * - Otherwise the session joins the addressed crew under the next free name, or without an
 *   address is `caller-unbound`.
 */
export async function storeJoin(
  context: StoreServiceContext,
  request: {
    readonly address?: string;
    /** Resolve `APP` to the app's default crew. */
    readonly defaultCrew?: boolean;
    /** The session a Mistral clear moves. */
    readonly mistralPrevious?: string;
    /** The join comes from the Mistral start hook. */
    readonly mistralHook?: boolean;
    readonly version: string;
    /** Runs with the crew once it is known and before the join writes anything; a throw refuses it. */
    readonly prepare?: (crew: string) => void;
  },
  session = sessionOf(context.env, context.layout),
): Promise<JoinOutput> {
  if (session === null) {
    throw new StoreError("session-required");
  }
  if (!CONVERSATION_ID_PATTERN.test(session.conversation)) {
    throw new StoreError("invalid-conversation-id");
  }
  const target =
    request.address === undefined
      ? null
      : registeredRecipient(context.layout, request.address, "crew-unconfigured", {
          defaultCrew: request.defaultCrew === true,
        });
  if (session.crew !== undefined && target !== null && target !== session.crew) {
    throw new ReasonedStoreError("session-in-crew", session.crew);
  }
  const crews = registry(context);
  const current = callerSession(context, crews, session);
  if (current !== undefined) {
    refuseOtherCrew(current, target);
    request.prepare?.(current.crew);
    return startSession(context, crews, current.name, request, {
      joined: false,
      ...(crews.cleared === undefined ? {} : { cleared: crews.cleared }),
    });
  }
  const moved =
    request.mistralPrevious === undefined
      ? undefined
      : sessionNamed(crews, request.mistralPrevious);
  if (moved !== undefined) {
    refuseOtherCrew(moved, target);
    request.prepare?.(moved.crew);
    const next = writeRegistry(context, crews, (draft) => {
      moveSession(draft, moved.name, session.conversation, {
        field: "clearedFrom",
        from: [moved.conversation],
      });
    });
    return startSession(context, next, moved.name, request, {
      cleared: { from: moved.conversation },
      joined: false,
    });
  }
  if (target === null) {
    throw new StoreError("caller-unbound");
  }
  request.prepare?.(target);
  const { name, next } = addSession(context, target, session.harness, session.conversation);
  return startSession(context, next, name, request, { joined: true });
}

/**
 * The crew's counts, the session's items, those it lost since its last start and the next command,
 * as `crew join` prints them. Read before the join records the new start; the inbox count is what
 * `msg inbox` would leave the session among `members` to handle.
 */
function orientation(store: Store, actor: SessionActor, members: CrewState) {
  const { crew, session } = actor;
  const counts = {
    holds: store.index
      .rows("holds")
      .filter((hold) => hold.state === "active" && holdsCrew(hold, crew)).length,
    inbox: takeInbox(store, actor, members, true).messages.filter(({ fyi }) => !fyi).length,
    questions: store.index
      .rows("questions")
      .filter((question) => question.crew === crew && question.state === "pending").length,
  };
  const { items, lost } = sessionWork(store, session);
  let next: string | null = null;
  if (counts.inbox > 0) {
    next = "msg inbox";
  } else if (counts.questions > 0) {
    next = "question list";
  } else if (items.length > 0) {
    next = `work show ${items[0]}`;
  }
  return { counts, items, lost, next };
}

/** Record a `session.started` event for the named session and print its orientation. */
async function startSession(
  context: StoreServiceContext,
  current: Registry,
  name: string,
  request: { readonly version: string; readonly mistralHook?: boolean },
  change: { readonly joined: boolean; readonly cleared?: { readonly from: string } },
): Promise<JoinOutput> {
  // The first start hook of a Mistral session shows that its conversation exists.
  const crews =
    request.mistralHook === true && sessionNamed(current, name)!.hookedAt === undefined
      ? writeRegistry(context, current, (draft) => {
          draft.sessions.find((session) => session.name === name)!.hookedAt = context
            .clock()
            .toISOString();
        })
      : current;
  const record = sessionNamed(crews, name)!;
  const members = await crewState(context, crews, record.crew, name);
  const actor = { conversation: record.conversation, crew: record.crew, session: name };
  return withStore(context, (store) => {
    const oriented = orientation(store, actor, members);
    recordSession(
      store,
      { conversation: record.conversation, crew: record.crew },
      {
        harness: record.harness,
        key: randomUUID(),
        ...(change.cleared === undefined ? {} : { replaced: change.cleared.from }),
        session: name,
        version: request.version,
      },
    );
    return {
      ...(change.cleared === undefined ? {} : { cleared: change.cleared }),
      crew: record.crew,
      joined: change.joined,
      schema: 1 as const,
      session: sessionView(crews, record),
      ...oriented,
    };
  });
}

/**
 * `crew join CREW --harness HARNESS --conversation ID`: join another session to the crew, or resume
 * its membership, and record its session start, as its own `crew join` would. Only the operator or
 * a session of the app at `.` may.
 */
export async function storeRecordJoin(
  context: StoreServiceContext,
  request: {
    readonly address: string;
    readonly defaultCrew?: boolean;
    readonly harness: string;
    readonly conversation: string;
    readonly version: string;
  },
): Promise<JoinOutput> {
  const { conversation } = request;
  if (!(HARNESSES as readonly string[]).includes(request.harness)) {
    throw new ReasonedStoreError("harness-unknown", HARNESSES.join(", "));
  }
  if (!CONVERSATION_ID_PATTERN.test(conversation)) {
    throw new StoreError("invalid-conversation-id");
  }
  const harness = request.harness as Harness;
  const crew = registeredRecipient(context.layout, request.address, "crew-unconfigured", {
    defaultCrew: request.defaultCrew === true,
  });
  const crews = registry(context);
  rootCaller(context.layout, identifyCaller(crews, context.env, context.layout));
  const existing = sessionWithConversation(crews, harness, conversation);
  refuseOtherCrew(existing, crew);
  if (existing !== undefined) {
    return startSession(context, crews, existing.name, request, { joined: false });
  }
  const { name, next } = addSession(context, crew, harness, conversation);
  return startSession(context, next, name, request, { joined: true });
}

/** Remove a session's wake files. */
function removeWakeFiles(context: StoreServiceContext, name: string): void {
  for (const path of sessionWakeFiles(context.layout, name)) {
    rmSync(path, { force: true });
  }
}

/**
 * `crew leave [SESSION]`: remove the calling session, or the named one. A session may name itself;
 * naming another needs the operator or a session of the app at `.`. The store records the leave,
 * which closes the messages sent to that session alone, returns what it had taken and passes its
 * pending questions to the lead; a running session of the crew is woken for the returned messages.
 */
export async function storeLeave(
  context: StoreServiceContext,
  request: { readonly name?: string },
): Promise<LeaveOutput> {
  const crews = registry(context);
  const actor = identifyCaller(crews, context.env, context.layout);
  let name = request.name;
  if (name === undefined) {
    if (isOperator(actor)) {
      throw new StoreError("session-required");
    }
    name = (actor as SessionActor).session;
  }
  // Removing another session needs the operator or a session of the app at `.`, and that it stops.
  const other = isOperator(actor) || (actor as SessionActor).session !== name;
  if (other) {
    rootCaller(context.layout, actor);
  }
  const record = sessionNamed(crews, name);
  if (record === undefined) {
    throw new ReasonedStoreError("session-unknown", name);
  }
  if (other && knownToRun((await sessionStates(context, [record])).get(name)!)) {
    throw new ReasonedStoreError("session-running", name);
  }
  const lead =
    crews.sessions.find((session) => session.crew === record.crew && session.name !== name)?.name ??
    null;
  // The store records the leave before the registry frees the name, so a repeat after a crash
  // finishes it and no join takes the name with the session's messages and items.
  await withStore(context, async (store) => {
    store.append({
      actor,
      key: `session.left:${name}:${record.joinedAt}`,
      kind: "session.left",
      payload: { crew: record.crew, lead, session: name },
    });
    // The registry as it is now: the probe above may have taken long, and a repeat finds no record.
    updateRegistry(context.clock, context.layout, null, (draft) => {
      draft.sessions = draft.sessions.filter(
        (session) => session.name !== name || session.joinedAt !== record.joinedAt,
      );
    });
    removeWakeFiles(context, name);
    await wakeRecipient(wakeContext(context, store), record.crew);
  });
  return { crew: record.crew, lead, schema: 1, session: name };
}

/**
 * `session rebind SESSION --from ID --to ID`: move a Codex session to the thread a reset started,
 * after Workspace Kit has observed the reset in its managed pane.
 */
export async function storeSessionRebind(
  context: StoreServiceContext,
  request: {
    readonly name: string;
    readonly from: string;
    readonly to: string;
    readonly version: string;
  },
) {
  const { from, name, to } = request;
  if (!CONVERSATION_ID_PATTERN.test(from) || !CONVERSATION_ID_PATTERN.test(to) || from === to) {
    throw new ReasonedStoreError(
      "invalid-conversation-id",
      "supply distinct canonical UUIDs for --from and --to",
    );
  }
  const crews = registry(context);
  const record = sessionNamed(crews, name);
  if (record === undefined) {
    throw new ReasonedStoreError("session-unknown", name);
  }
  if (record.harness !== "codex") {
    throw new StoreError("rebind-not-codex");
  }
  const caller = identifyCaller(crews, context.env, context.layout);
  if (
    !isOperator(caller) &&
    ((caller as SessionActor).session !== name ||
      sessionOf(context.env, context.layout)?.conversation !== record.conversation)
  ) {
    throw new StoreError("not-owner");
  }
  const crew = record.crew;
  const key = `rebind:${to}`;
  return withStore(context, async (store) => {
    const check = () => {
      if (registry(context).revision !== crews.revision) {
        throw new StoreError("registry-conflict");
      }
      const other = sessionWithConversation(crews, "codex", to);
      if (other !== undefined && other.name !== name) {
        throw new StoreError("caller-bound");
      }
      const prior = store.event(`session.started:${key}`);
      const exact =
        prior?.kind === "session.started" &&
        prior.payload.session === name &&
        prior.payload.conversation === to &&
        prior.payload.replaced === from;
      if (
        record.conversation === to &&
        record.codexResetFrom?.at(-1) === from &&
        (prior === undefined || exact)
      ) {
        return true;
      }
      if (
        record.conversation !== from ||
        prior !== undefined ||
        record.codexResetFrom?.includes(to)
      ) {
        throw new StoreError("rebind-source-mismatch");
      }
      return false;
    };
    const output = (revision: number, seq: number, duplicate: boolean) => ({
      bound: !duplicate,
      conversation: to,
      crew,
      duplicate,
      harness: "codex" as const,
      registry: { revision },
      replaced: { from, revision },
      schema: 1 as const,
      seq,
      session: name,
    });
    const start = () =>
      recordSession(
        store,
        { conversation: to, crew },
        { harness: "codex", key, replaced: from, session: name, version: request.version },
      );
    const retrySeq = store.transaction(() => {
      if (!check()) {
        return undefined;
      }
      const prior = store.event(`session.started:${key}`);
      if (prior !== undefined) {
        return prior.seq;
      }
      // Prune keeps the latest start per session, so a later join may replace the reset receipt.
      const latest = store.index.get("sessions", [name]);
      if (latest?.conversation === to) {
        return Number(latest.seq);
      }
      return start().seq;
    });
    if (retrySeq !== undefined) {
      return output(crews.revision, retrySeq, true);
    }
    let reason: string | null;
    try {
      const root = realpathSync(context.layout.root);
      const cwd = realpathSync(crewWorkingDirectory(root, context.layout.config, crew));
      const codexNativeCwd = realpathSync(codexNativeDirectory(root, context.layout.config, crew));
      const client = await connectCodex(context, 15_000);
      try {
        reason = await verifyResetThread(client, { codexNativeCwd, cwd, from, thread: to });
      } finally {
        client.close();
      }
    } catch {
      throw new StoreError("rebind-native-unavailable");
    }
    if (reason !== null) {
      throw new ReasonedStoreError("rebind-thread-unverified", reason);
    }
    return store.transaction(() => {
      check();
      const event = start();
      const next = writeRegistry(context, crews, (draft) => {
        moveSession(draft, name, to, { field: "codexResetFrom", from: [from] });
      });
      return output(next.revision, event.seq, false);
    });
  });
}

/** How often a Pi rebind reads the registry again after another writer changed it. */
const REBIND_ATTEMPTS = 5;

/**
 * `harness wakes --harness pi --conversation TO --from ID...`: after `/new`, move the Pi session
 * to TO. `from` lists the conversations the same Pi process left by `/new` since it started,
 * resumed or forked, oldest first, so a quick second `/new` finds the session also before the first
 * one's relay moved it. The session is the one with the latest of them, and its server status, when
 * a relay wrote one, must name the same Pi process generation. A TO that a session has or left
 * needs nothing, so a late relay never moves a session back.
 */
export async function storeFrontendRebind(
  context: StoreServiceContext,
  request: {
    readonly from: readonly string[];
    readonly to: string;
    readonly frontend: Pick<Frontend, "pid" | "startTime">;
    readonly version: string;
  },
): Promise<{ readonly session: string } | null> {
  const { from, frontend, to } = request;
  for (let attempt = 1; ; attempt++) {
    const crews = registry(context);
    const pi = crews.sessions.filter(({ harness }) => harness === "pi");
    if (pi.some((each) => each.conversation === to || (each.clearedFrom ?? []).includes(to))) {
      return null;
    }
    const index = from.findLastIndex((id) => pi.some((each) => each.conversation === id));
    if (index < 0) {
      throw new StoreError("rebind-source-mismatch");
    }
    const record = pi.find((each) => each.conversation === from[index])!;
    // A session no relay found yet, as after a join just before `/new`, has no status.
    const status = readWakeServerStatus(context.layout, record.name);
    if (
      status !== null &&
      (status.frontend?.pid !== frontend.pid || status.frontend.startTime !== frontend.startTime)
    ) {
      throw new StoreError("rebind-frontend-mismatch");
    }
    const { conversation, crew, name } = record;
    try {
      // eslint-disable-next-line no-await-in-loop
      return await withStore(context, (store) =>
        store.transaction(() => {
          recordSession(
            store,
            { conversation: to, crew },
            {
              harness: "pi",
              key: `rebind:${to}`,
              replaced: conversation,
              session: name,
              version: request.version,
            },
          );
          writeRegistry(context, crews, (draft) => {
            moveSession(draft, name, to, { field: "clearedFrom", from: from.slice(index) });
          });
          return { session: name };
        }),
      );
    } catch (error) {
      if (
        attempt >= REBIND_ATTEMPTS ||
        !(error instanceof StoreError && error.code === "registry-conflict")
      ) {
        throw error;
      }
    }
  }
}
