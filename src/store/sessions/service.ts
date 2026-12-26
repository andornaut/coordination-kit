// `crew join` adds the calling session to a crew, or resumes its membership, and records its
// session start; `crew leave` removes a session and `crew transfer` changes a crew's lead.
// Identity comes from the registry: a session is a harness and a conversation ID in one crew.
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";

import { sessionWakeFiles } from "../../adapters/shared/wakeFile.ts";
import { VibeHookError, vibeSessionEnd, withVibeStart } from "../../adapters/vibe/session.ts";
import { isIgnored, systemGit } from "../../core/git.ts";
import { CONVERSATION_ID_PATTERN } from "../../core/validate.ts";
import {
  crewLead,
  makeLead,
  moveSession,
  nextSessionName,
  sessionNamed,
  sessionOnHarness,
  sessionWithConversation,
} from "../../registry/crews.ts";
import type { Harness, Registry, SessionRecord } from "../../registry/schema.ts";
import { updateRegistry } from "../../registry/store.ts";
import { harnessSession, registeredRecipient } from "../addresses.ts";
import { registry, type StoreServiceContext, withStore } from "../context.ts";
import { requireIgnoredState, type Store } from "../db.ts";
import { type CrewState, crewState, takeInbox } from "../messages/messages.ts";
import { wakeRecipient } from "../messages/wake.ts";
import { ReasonedStoreError, StoreError } from "../types.ts";
import { sessionWork } from "../work-records/work.ts";
import {
  callerUnbound,
  identifyCaller,
  isOperator,
  rootCaller,
  type SessionActor,
  sessionOf,
} from "./identity.ts";
import { knownToRun, reachable, sessionStates } from "./running.ts";
import { recordSession, writeRegistry } from "./sessions.ts";

/** A session as `crew join` prints it. */
interface SessionView {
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
  readonly counts: { readonly inbox: number; readonly questions: number };
  /** Present when this join moved a Claude or Vibe session to its cleared conversation. */
  readonly cleared?: { readonly from: string };
  /** Present when this join took the place of a stopped session's conversation. */
  readonly replaced?: { readonly from: string };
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

/** What `crew transfer` prints. */
export interface TransferOutput {
  readonly schema: 1;
  readonly crews: readonly {
    readonly crew: string;
    readonly lead: string;
    readonly harness: Harness;
    /** The lead before: the same session when it already led. */
    readonly previous: string;
  }[];
}

type Session = NonNullable<ReturnType<typeof sessionOf>>;

function sessionView(crews: Registry, session: SessionRecord): SessionView {
  return {
    conversation: session.conversation,
    harness: session.harness,
    joinedAt: session.joinedAt,
    lead: crewLead(crews, session.crew)?.name === session.name,
    name: session.name,
  };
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

/** Remove a session's wake files. */
function removeWakeFiles(context: StoreServiceContext, name: string): void {
  for (const path of sessionWakeFiles(context.layout, name)) {
    rmSync(path, { force: true });
  }
}

/**
 * Give `conversation` the crew's one place on `harness`. A session that has it and runs, or may run,
 * is `session-running`. One that stopped, or is only assumed to run, hands over: the conversation
 * takes its name, and with it its messages, items and questions. Other sessions may have joined
 * since the registry was read, so only a change of this place is `registry-conflict`. The registry
 * is the first state a root gets, so state Git does not ignore is refused before it.
 */
async function addSession(
  context: StoreServiceContext,
  crews: Registry,
  crew: string,
  { conversation, harness }: { readonly conversation: string; readonly harness: Harness },
): Promise<{ next: Registry; name: string; replaced?: { from: string } }> {
  requireIgnoredState(context, context.layout);
  const holder = sessionOnHarness(crews, crew, harness);
  if (holder !== undefined) {
    if (reachable((await sessionStates(context, [holder])).get(holder.name)!)) {
      throw new ReasonedStoreError(
        "session-running",
        `${holder.name} is the ${harness} session of ${crew}, which has one per harness; ` +
          "end it first or join another crew",
      );
    }
    // Before the registry names the new conversation, whose wake server writes them again.
    removeWakeFiles(context, holder.name);
  }
  let name = "";
  const next = updateRegistry(context.clock, context.layout, null, (draft) => {
    const current = sessionOnHarness(draft, crew, harness);
    if (
      current?.conversation !== holder?.conversation ||
      sessionWithConversation(draft as Registry, harness, conversation) !== undefined
    ) {
      throw new StoreError("registry-conflict");
    }
    name =
      current?.name ?? nextSessionName(draft as Registry, context.layout.config, crew, harness);
    if (current === undefined && sessionNamed(draft as Registry, name) !== undefined) {
      throw new ReasonedStoreError("session-name-taken", name);
    }
    const record = { conversation, crew, harness, joinedAt: context.clock().toISOString(), name };
    if (current === undefined) {
      draft.sessions.push(record);
    } else {
      draft.sessions[draft.sessions.indexOf(current)] = record;
    }
  });
  return {
    name,
    next,
    ...(holder === undefined ? {} : { replaced: { from: holder.conversation } }),
  };
}

/**
 * Resolve a hook's configured crew, `APP` alone being the app's default crew, and ensure marker
 * state stays in ignored storage.
 */
function vibeHookCrew(context: StoreServiceContext, address: string): string {
  if (context.env.VIBE_SESSION === "1") {
    throw new StoreError("caller-unbound");
  }
  const crew = registeredRecipient(context.layout, address, "crew-unknown");
  if (!isIgnored(systemGit(context.env), context.layout.root, ".coordination-kit/")) {
    throw new StoreError("state-not-ignored");
  }
  return crew;
}

/**
 * `crew join CREW --vibe-hook`: join from the Vibe start hook. A `clear` start moves the
 * session whose conversation the previous marker names; any other unregistered clear is
 * `caller-unbound`.
 */
export async function storeVibeJoin(
  context: StoreServiceContext,
  request: Parameters<typeof storeJoin>[1] & { readonly address: string },
  raw: unknown,
): Promise<JoinOutput> {
  const crew = vibeHookCrew(context, request.address);
  try {
    return await withVibeStart(context.layout, crew, raw, async (marker, previous, source) => {
      const crews = registry(context);
      const current = sessionWithConversation(crews, "vibe", marker.conversation);
      const prior =
        source === "clear" && previous !== null && previous.conversation !== marker.conversation
          ? sessionWithConversation(crews, "vibe", previous.conversation)
          : undefined;
      if (source === "clear" && current === undefined && prior?.crew !== crew) {
        throw new StoreError("caller-unbound");
      }
      return storeJoin(
        context,
        {
          ...request,
          vibeHook: true,
          ...(prior === undefined ? {} : { vibePrevious: prior.name }),
        },
        sessionOf(context.env, context.layout, marker),
      );
    });
  } catch (error) {
    throw hookRefusal(error);
  }
}

/** A Vibe hook's error as the refusal of its code; any other error as it is. */
function hookRefusal(error: unknown): unknown {
  return error instanceof VibeHookError ? new StoreError(error.code) : error;
}

/** `session end CREW`: the Vibe end hook. */
export function storeVibeEnd(context: StoreServiceContext, address: string, raw: unknown) {
  try {
    return vibeSessionEnd(context.layout, vibeHookCrew(context, address), raw);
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
 * - A Vibe clear start moves the session the previous marker names, with `cleared`.
 * - Otherwise the session joins the addressed crew as its one session on the harness, in the place
 *   of one that stopped (see `addSession`), or without an
 *   address is `caller-unbound`.
 */
export async function storeJoin(
  context: StoreServiceContext,
  request: {
    readonly address?: string;
    /** The session a Vibe clear moves. */
    readonly vibePrevious?: string;
    /** The join comes from the Vibe start hook. */
    readonly vibeHook?: boolean;
    readonly version: string;
  },
  session = sessionOf(context.env, context.layout),
): Promise<JoinOutput> {
  if (session === null) {
    throw new StoreError("session-required");
  }
  if (!CONVERSATION_ID_PATTERN.test(session.conversation)) {
    throw new StoreError("conversation-id-invalid");
  }
  const target =
    request.address === undefined
      ? null
      : registeredRecipient(context.layout, request.address, "crew-unknown");
  if (session.crew !== undefined && target !== null && target !== session.crew) {
    throw new ReasonedStoreError("session-in-crew", session.crew);
  }
  const crews = registry(context);
  const current = callerSession(context, crews, session);
  if (current !== undefined) {
    refuseOtherCrew(current, target);
    return startSession(context, crews, current.name, request, {
      joined: false,
      ...(crews.cleared === undefined ? {} : { cleared: crews.cleared }),
    });
  }
  const moved =
    request.vibePrevious === undefined ? undefined : sessionNamed(crews, request.vibePrevious);
  if (moved !== undefined) {
    refuseOtherCrew(moved, target);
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
    throw callerUnbound();
  }
  const added = await addSession(context, crews, target, session);
  return startSession(context, added.next, added.name, request, joinedAs(added));
}

/**
 * The crew's counts, the session's items, those it lost since its last start and the next command,
 * as `crew join` prints them. Read before the join records the new start; the inbox count is what
 * `msg inbox` would leave the session among `members` to handle.
 */
function orientation(store: Store, actor: SessionActor, members: CrewState) {
  const { crew, session } = actor;
  const counts = {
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

/** What a join reports of a session `addSession` added. */
function joinedAs({ replaced }: { readonly replaced?: { readonly from: string } }) {
  return { joined: true, ...(replaced === undefined ? {} : { replaced }) };
}

/** Record a `session.started` event for the named session and print its orientation. */
async function startSession(
  context: StoreServiceContext,
  current: Registry,
  name: string,
  request: { readonly version: string; readonly vibeHook?: boolean },
  change: Pick<JoinOutput, "cleared" | "joined" | "replaced">,
): Promise<JoinOutput> {
  // The first start hook of a Vibe session shows that its conversation exists.
  const crews =
    request.vibeHook === true && sessionNamed(current, name)!.hookedAt === undefined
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
      ...(change.replaced === undefined ? {} : { replaced: change.replaced }),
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
    readonly harness: string;
    readonly conversation: string;
    readonly version: string;
  },
): Promise<JoinOutput> {
  const { conversation } = request;
  const harness = request.harness as Harness;
  const crew = registeredRecipient(context.layout, request.address, "crew-unknown");
  const crews = registry(context);
  rootCaller(context.layout, identifyCaller(crews, context.env, context.layout));
  const existing = sessionWithConversation(crews, harness, conversation);
  refuseOtherCrew(existing, crew);
  if (existing !== undefined) {
    return startSession(context, crews, existing.name, request, { joined: false });
  }
  const added = await addSession(context, crews, crew, { conversation, harness });
  return startSession(context, added.next, added.name, request, joinedAs(added));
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
      throw new ReasonedStoreError(
        "session-required",
        "name the session, as crew list prints it: crew leave SESSION",
      );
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
    await wakeRecipient({ ...context, store }, record.crew);
  });
  return { crew: record.crew, lead, schema: 1, session: name };
}

/**
 * `crew transfer`: make the session of `harness` the lead in each of `crews`. All crews change or
 * none. The messages the lead is offered go to the new one, which is woken for them; taken
 * messages, items and questions stay with their session.
 */
export async function storeTransfer(
  context: StoreServiceContext,
  request: { readonly crews: readonly string[]; readonly harness: Harness },
): Promise<TransferOutput> {
  const crews = registry(context);
  const { harness } = request;
  const result = request.crews.map((crew) => ({
    crew,
    harness,
    lead: harnessSession(crews, crew, harness).name,
    previous: crewLead(crews, crew)!.name,
  }));
  const changed = result.filter(({ lead, previous }) => lead !== previous);
  if (changed.length > 0) {
    await withStore(context, async (store) => {
      updateRegistry(context.clock, context.layout, crews.revision, (draft) => {
        for (const { lead } of changed) {
          makeLead(draft, lead);
        }
      });
      for (const { crew } of changed) {
        // One wake at a time, as every command sends them.
        // eslint-disable-next-line no-await-in-loop
        await wakeRecipient({ ...context, store }, crew);
      }
    });
  }
  return { crews: result, schema: 1 };
}
