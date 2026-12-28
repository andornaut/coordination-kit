// `session join` adds the calling session to a role, or resumes its membership, and records its
// session start; `session remove` removes a session and `session lead` changes a role's lead.
// Identity comes from the registry: a session is a harness and a conversation ID in one role.
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";

import { recordAct } from "../../adapters/shared/kitAct.ts";
import { sessionWakeFiles } from "../../adapters/shared/wakeFile.ts";
import { VibeHookError, vibeSessionEnd, withVibeStart } from "../../adapters/vibe/session.ts";
import { isOneOff, isTaskName, roleOf, sessionLabel, splitAddress } from "../../core/address.ts";
import { isIgnored, systemGit } from "../../core/git.ts";
import { CONVERSATION_ID_PATTERN } from "../../core/validate.ts";
import type { Harness, Registry, SessionRecord } from "../../registry/schema.ts";
import {
  isLead,
  leadAt,
  makeLead,
  moveSession,
  nextSessionName,
  sessionNamed,
  sessionOnHarness,
  sessionWithConversation,
} from "../../registry/sessions.ts";
import { updateRegistry } from "../../registry/store.ts";
import { oneSession, registeredRecipient } from "../addresses.ts";
import { registry, type StoreServiceContext, withStore } from "../context.ts";
import { requireIgnoredState, type Store } from "../db.ts";
import { type Members, membersAt, takeMessages } from "../messages/messages.ts";
import { wakeRecipient } from "../messages/wake.ts";
import { type Actor, ReasonedStoreError, StoreError } from "../types.ts";
import { sessionWork } from "../work-records/work.ts";
import {
  callerUnbound,
  identifyCaller,
  isOperator,
  OPERATOR_ACTOR,
  rootCaller,
  type SessionActor,
  sessionOf,
} from "./identity.ts";
import { knownToRun, reachable, sessionStates } from "./running.ts";
import { recordSession, writeRegistry } from "./sessions.ts";

/** A session as `session join` prints it. */
interface SessionView {
  readonly name: string;
  readonly harness: Harness;
  readonly conversation: string;
  readonly lead: boolean;
  readonly joinedAt: string;
}

/** What `session join` prints. */
export interface JoinOutput {
  readonly schema: 2;
  /** False when the membership already existed. */
  readonly joined: boolean;
  readonly address: string;
  readonly session: SessionView;
  readonly items: readonly string[];
  /** The items another session took from this one since its last start and still has. */
  readonly lost: readonly { readonly item: string; readonly session: string }[];
  readonly counts: { readonly messages: number; readonly questions: number };
  /** Present when this join moved a Claude or Vibe session to its cleared conversation. */
  readonly cleared?: { readonly from: string };
  /** Present when this join took the place of a stopped session's conversation. */
  readonly replaced?: { readonly from: string };
  /** The next command: read the messages, else answer the questions, else show the first item. */
  readonly next: string | null;
}

/** What `session remove` prints. */
export interface SessionRemoveOutput {
  readonly schema: 2;
  /** The key that the session had. */
  readonly session: string;
  readonly address: string;
  readonly harness: Harness;
  /** The key of the role's lead afterwards, or null. */
  readonly lead: string | null;
}

/** What `session lead` prints. */
export interface LeadOutput {
  readonly schema: 2;
  readonly leads: readonly {
    readonly address: string;
    readonly lead: string;
    readonly harness: Harness;
    /** The lead before: the same session when it already led. */
    readonly previous: string;
    readonly previousHarness: Harness;
  }[];
}

type Session = NonNullable<ReturnType<typeof sessionOf>>;

function sessionView(registered: Registry, session: SessionRecord): SessionView {
  return {
    conversation: session.conversation,
    harness: session.harness,
    joinedAt: session.joinedAt,
    lead: isLead(registered, session),
    name: session.name,
  };
}

/** The calling session's record, or undefined when it is not registered. */
function callerSession(
  context: StoreServiceContext,
  registered: Registry,
  session: Session,
): SessionRecord | undefined {
  try {
    const actor = identifyCaller(registered, context.env, context.layout, session) as SessionActor;
    return sessionNamed(registered, actor.session);
  } catch (error) {
    if (error instanceof StoreError && error.code === "caller-unbound") {
      return undefined;
    }
    throw error;
  }
}

/** A conversation belongs to one session: refuse one registered in another role. */
function refuseOtherAddress(existing: SessionRecord | undefined, address: string | null): void {
  if (existing !== undefined && address !== null && existing.address !== address) {
    throw new ReasonedStoreError("session-in-role", existing.address);
  }
}

/** Refuse to join the address of a one-off session, which has only the one started there. */
function refuseOneOffJoin(address: string): void {
  if (isOneOff(address)) {
    throw new ReasonedStoreError(
      "address-unknown",
      `${address} is a one-off session; join its role, ${roleOf(address)}`,
    );
  }
}

/**
 * The address of the next one-off task of the role that `address` names. The numbers count up in a
 * project. The store keeps the latest start of every session, so none is used again.
 */
export async function storeNextTask(
  context: StoreServiceContext,
  address: string,
): Promise<string> {
  const role = registeredRecipient(context.layout, address, "address-unknown");
  if (isOneOff(role)) {
    throw new ReasonedStoreError("address-unknown", `${role} is a one-off session; give its role`);
  }
  const { project } = splitAddress(role);
  const started = await withStore(
    context,
    (store) => store.index.rows("sessions").map((row) => String(row.address)),
    { existingOnly: true },
  );
  const registered = registry(context).sessions.map((session) => session.address);
  const last = [...started, ...registered]
    .map((used) => splitAddress(used))
    .filter(({ oneOff, project: other }) => other === project && isTaskName(oneOff ?? ""))
    .reduce((highest, { oneOff }) => Math.max(highest, Number(oneOff!.slice("task-".length))), 0);
  return `${role}/task-${last + 1}`;
}

/** Remove a session's wake files. */
function removeWakeFiles(context: StoreServiceContext, name: string): void {
  for (const path of sessionWakeFiles(context.layout, name)) {
    rmSync(path, { force: true });
  }
}

/**
 * Give `conversation` the role's one place on `harness`. A session that has it and runs, or may
 * run, is `session-running`. One that stopped, or is only assumed to run, hands over: the
 * conversation takes its name, and with it its messages, items and questions. Other sessions may
 * have joined since the registry was read, so only a change of this place is `registry-conflict`.
 * The registry is the first state a root gets, so state Git does not ignore is refused before it.
 */
async function addSession(
  context: StoreServiceContext,
  registered: Registry,
  address: string,
  { conversation, harness }: { readonly conversation: string; readonly harness: Harness },
): Promise<{ next: Registry; name: string; replaced?: { from: string } }> {
  requireIgnoredState(context, context.layout);
  const holder = sessionOnHarness(registered, address, harness);
  if (holder !== undefined) {
    if (reachable((await sessionStates(context, [holder])).get(holder.name)!)) {
      throw new ReasonedStoreError(
        "session-running",
        `${sessionLabel(holder)} is the session of the role, which has one per harness; ` +
          "end it first or join another role",
      );
    }
    // Before the registry names the new conversation, whose connection writes them again.
    removeWakeFiles(context, holder.name);
  }
  let name = "";
  const next = updateRegistry(context.clock, context.layout, null, (draft) => {
    const current = sessionOnHarness(draft, address, harness);
    if (
      current?.conversation !== holder?.conversation ||
      sessionWithConversation(draft as Registry, harness, conversation) !== undefined
    ) {
      throw new StoreError("registry-conflict");
    }
    name =
      current?.name ?? nextSessionName(draft as Registry, context.layout.config, address, harness);
    if (current === undefined && sessionNamed(draft as Registry, name) !== undefined) {
      throw new ReasonedStoreError("session-name-taken", name);
    }
    const record = {
      address,
      conversation,
      harness,
      joinedAt: context.clock().toISOString(),
      name,
    };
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
 * Resolve the address VALUE of a hook, `PROJECT` alone being the project's default role, and ensure
 * marker state stays in ignored storage.
 */
function vibeHookAddress(context: StoreServiceContext, value: string): string {
  if (context.env.VIBE_SESSION === "1") {
    throw new StoreError("caller-unbound");
  }
  const address = registeredRecipient(context.layout, value, "address-unknown");
  if (!isIgnored(systemGit(context.env), context.layout.root, ".coordination-kit/")) {
    throw new StoreError("state-not-ignored");
  }
  return address;
}

/**
 * `session join ADDRESS --vibe-hook`: join from the Vibe start hook. A `clear` start moves the
 * session whose conversation the previous marker names; any other unregistered clear is
 * `caller-unbound`.
 */
export async function storeVibeJoin(
  context: StoreServiceContext,
  request: Parameters<typeof storeJoin>[1] & { readonly address: string },
  raw: unknown,
): Promise<JoinOutput> {
  const address = vibeHookAddress(context, request.address);
  try {
    return await withVibeStart(context.layout, address, raw, async (marker, previous, source) => {
      const registered = registry(context);
      const current = sessionWithConversation(registered, "vibe", marker.conversation);
      const prior =
        source === "clear" && previous !== null && previous.conversation !== marker.conversation
          ? sessionWithConversation(registered, "vibe", previous.conversation)
          : undefined;
      if (source === "clear" && current === undefined && prior?.address !== address) {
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

/** `session end ADDRESS`: the Vibe end hook. */
export function storeVibeEnd(context: StoreServiceContext, address: string, raw: unknown) {
  try {
    return vibeSessionEnd(context.layout, vibeHookAddress(context, address), raw);
  } catch (error) {
    throw hookRefusal(error);
  }
}

/**
 * Add the calling session to the role `address` names, or resume its membership without an
 * address, then record its session start. A plain shell is `session-required`.
 *
 * - A registered session resumes (`joined` false). An address of another role is `session-in-role`.
 *   A Claude session cleared from a session's conversation is that session from its first command
 *   (see `registry`); when that command is this join, the output has `cleared`.
 * - A Vibe clear start moves the session the previous marker names, with `cleared`.
 * - Otherwise the session joins the addressed role as its one session on the harness, in the place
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
      : registeredRecipient(context.layout, request.address, "address-unknown");
  if (session.address !== undefined && target !== null && target !== session.address) {
    throw new ReasonedStoreError("session-in-role", session.address);
  }
  const registered = registry(context);
  const current = callerSession(context, registered, session);
  if (current !== undefined) {
    refuseOtherAddress(current, target);
    return startSession(context, registered, current.name, request, {
      joined: false,
      ...(registered.cleared === undefined ? {} : { cleared: registered.cleared }),
    });
  }
  const moved =
    request.vibePrevious === undefined ? undefined : sessionNamed(registered, request.vibePrevious);
  if (moved !== undefined) {
    refuseOtherAddress(moved, target);
    const next = writeRegistry(context, registered, (draft) => {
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
  refuseOneOffJoin(target);
  const added = await addSession(context, registered, target, session);
  return startSession(context, added.next, added.name, request, joinedAs(added));
}

/**
 * The role's counts, the session's items, those it lost since its last start and the next command,
 * as `session join` prints them. Read before the join records the new start; the message count is
 * what `msg list` would leave the session among `members` to handle.
 */
function orientation(store: Store, actor: SessionActor, members: Members) {
  const { address, session } = actor;
  const counts = {
    messages: takeMessages(store, actor, members, true).messages.filter(({ fyi }) => !fyi).length,
    questions: store.index
      .rows("questions")
      .filter((question) => question.address === address && question.state === "pending").length,
  };
  const { items, lost } = sessionWork(store, session);
  let next: string | null = null;
  if (counts.messages > 0) {
    next = "msg list";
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
  const registered =
    request.vibeHook === true && sessionNamed(current, name)!.hookedAt === undefined
      ? writeRegistry(context, current, (draft) => {
          draft.sessions.find((session) => session.name === name)!.hookedAt = context
            .clock()
            .toISOString();
        })
      : current;
  const record = sessionNamed(registered, name)!;
  recordAct(join(context.layout.varDir, "launch"), record, "started");
  const members = await membersAt(context, registered, record.address, name);
  const actor = { address: record.address, conversation: record.conversation, session: name };
  return withStore(context, (store) => {
    const oriented = orientation(store, actor, members);
    recordSession(
      store,
      { address: record.address, conversation: record.conversation },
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
      address: record.address,
      joined: change.joined,
      schema: 2 as const,
      session: sessionView(registered, record),
      ...oriented,
    };
  });
}

/**
 * `session join ADDRESS --harness HARNESS --conversation ID`: join another session to the role, or
 * resume its membership, and record its session start, as its own `session join` would. Only the
 * operator or a session of the project at `.` may.
 */
export async function storeRecordJoin(
  context: StoreServiceContext,
  request: {
    readonly address: string;
    readonly harness: string;
    readonly conversation: string;
    readonly version: string;
    /** `session start` may add a one-off session. */
    readonly start?: boolean;
  },
): Promise<JoinOutput> {
  const { conversation } = request;
  const harness = request.harness as Harness;
  const address = registeredRecipient(context.layout, request.address, "address-unknown");
  const registered = registry(context);
  rootCaller(context.layout, identifyCaller(registered, context.env, context.layout));
  const existing = sessionWithConversation(registered, harness, conversation);
  refuseOtherAddress(existing, address);
  if (existing !== undefined) {
    return startSession(context, registered, existing.name, request, { joined: false });
  }
  if (request.start !== true) {
    refuseOneOffJoin(address);
  }
  const added = await addSession(context, registered, address, { conversation, harness });
  return startSession(context, added.next, added.name, request, joinedAs(added));
}

/** Record as `actor` that the session of `record` left its role, and return the role's lead after it. */
async function leaveRole(
  context: StoreServiceContext,
  registered: Registry,
  actor: Actor,
  record: SessionRecord,
): Promise<string | null> {
  const { name } = record;
  const lead =
    registered.sessions.find(
      (session) => session.address === record.address && session.name !== name,
    )?.name ?? null;
  // The store records the removal before the registry frees the name, so a repeat after a crash
  // finishes it and no join takes the name with the session's messages and items.
  await withStore(context, async (store) => {
    store.append({
      actor,
      key: `session.left:${name}:${record.joinedAt}`,
      kind: "session.left",
      payload: { address: record.address, lead, session: name },
    });
    // The registry as it is now: the probe above may have taken long, and a repeat finds no record.
    updateRegistry(context.clock, context.layout, null, (draft) => {
      draft.sessions = draft.sessions.filter(
        (session) => session.name !== name || session.joinedAt !== record.joinedAt,
      );
    });
    removeWakeFiles(context, name);
    // The messages to the item of a one-off session return to its role.
    await wakeRecipient({ ...context, store }, roleOf(record.address));
  });
  return lead;
}

/**
 * Remove the session `stopped`, which the caller stopped, from its role, as the operator. Another
 * registration under its name is `registry-conflict`.
 */
export async function storeStoppedRemove(
  context: StoreServiceContext,
  stopped: Pick<SessionRecord, "address" | "conversation" | "name">,
): Promise<void> {
  const registered = registry(context);
  const record = sessionNamed(registered, stopped.name);
  if (record === undefined) {
    return;
  }
  if (record.address !== stopped.address || record.conversation !== stopped.conversation) {
    throw new StoreError("registry-conflict");
  }
  await leaveRole(context, registered, OPERATOR_ACTOR, record);
}

/**
 * `session remove [ADDRESS]`: remove the calling session, or the one of a role; see `oneSession`. A
 * session may name itself or a one-off one; naming another needs the operator or a session
 * of the project at `.`. The store records the removal, which closes the messages sent to that session
 * alone, returns what it had taken and passes its pending questions to the lead; a running session of
 * the role is woken for the returned messages.
 */
export async function storeSessionRemove(
  context: StoreServiceContext,
  request?: { readonly address: string; readonly harness?: Harness },
): Promise<SessionRemoveOutput> {
  const registered = registry(context);
  const actor = identifyCaller(registered, context.env, context.layout);
  if (request === undefined && isOperator(actor)) {
    throw new ReasonedStoreError(
      "session-required",
      "name the session: session remove ADDRESS --harness HARNESS",
    );
  }
  const record =
    request === undefined
      ? sessionNamed(registered, (actor as SessionActor).session)!
      : oneSession(
          registered,
          registeredRecipient(context.layout, request.address, "address-unknown"),
          request.harness,
        );
  const { name } = record;
  // Removing another session needs the operator or a session of the project at `.`, unless it is a
  // one-off session, which any session can start and so end. It must have stopped.
  const other = isOperator(actor) || (actor as SessionActor).session !== name;
  if (other && !isOneOff(record.address)) {
    rootCaller(context.layout, actor);
  }
  if (other && knownToRun((await sessionStates(context, [record])).get(name)!)) {
    throw new ReasonedStoreError(
      "session-running",
      `${sessionLabel(record)} runs; stop it first with ` +
        `session stop ${record.address} --harness ${record.harness}`,
    );
  }
  const lead = await leaveRole(context, registered, actor, record);
  return { address: record.address, harness: record.harness, lead, schema: 2, session: name };
}

/**
 * `session lead`: make the session of `harness` the lead in each of `roles`. All roles change
 * or none. The messages the lead is offered go to the new one, which is woken for them; taken
 * messages, items and questions stay with their session.
 */
export async function storeLead(
  context: StoreServiceContext,
  request: { readonly roles: readonly string[]; readonly harness: Harness },
): Promise<LeadOutput> {
  const registered = registry(context);
  const { harness } = request;
  const leads = request.roles.map((address) => {
    if (isOneOff(address)) {
      throw new ReasonedStoreError(
        "address-unknown",
        `${address} is a one-off session, which has no lead`,
      );
    }
    const session = sessionOnHarness(registered, address, harness);
    if (session === undefined) {
      throw new ReasonedStoreError(
        "session-missing",
        `${address} has no ${harness} session; ` +
          `session start ${address} --harness ${harness} --lead starts one and makes it the lead`,
      );
    }
    const previous = leadAt(registered, address)!;
    return {
      address,
      harness,
      lead: session.name,
      previous: previous.name,
      previousHarness: previous.harness,
    };
  });
  const changed = leads.filter(({ lead, previous }) => lead !== previous);
  if (changed.length > 0) {
    await withStore(context, async (store) => {
      updateRegistry(context.clock, context.layout, registered.revision, (draft) => {
        for (const { lead } of changed) {
          makeLead(draft, lead);
        }
      });
      for (const { address } of changed) {
        // One wake at a time, as every command sends them.
        // eslint-disable-next-line no-await-in-loop
        await wakeRecipient({ ...context, store }, address);
      }
    });
  }
  return { leads, schema: 2 };
}
