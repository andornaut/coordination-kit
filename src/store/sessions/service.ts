// `crew join` adds the calling session to a crew, or resumes its membership, and records its
// session start; `crew leave` removes a session. Identity comes from the registry: a session is a
// harness and a conversation ID in one crew.
import { randomUUID } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import { performance } from "node:perf_hooks";

import { wakeFilePath, wakeServerPath } from "../../adapters/claude/wakeFile.ts";
import { verifyResetThread } from "../../adapters/codex/rebind.ts";
import { connectControl } from "../../adapters/codex/rpc.ts";
import {
  MistralHookError,
  mistralSessionEnd,
  withMistralStart,
} from "../../adapters/mistral/session.ts";
import { resolveCodexControlSocket } from "../../adapters/shared/endpoints.ts";
import { resolveRecipient } from "../../core/address.ts";
import { isIgnored, systemGit } from "../../core/git.ts";
import { CONVERSATION_ID_PATTERN } from "../../core/validate.ts";
import {
  crewLead,
  nextSessionName,
  sessionNamed,
  sessionWithConversation,
  setLineage,
} from "../../registry/crews.ts";
import { codexNativeDirectory, roleWorkingDirectory } from "../../registry/roleDirectory.ts";
import {
  type Harness,
  HARNESSES,
  type Registry,
  type RegistryDraft,
  type SessionRecord,
} from "../../registry/schema.ts";
import { RevisionConflict, updateRegistry } from "../../registry/store.ts";
import { refusing } from "../addresses.ts";
import { registry, type StoreServiceContext, withStore } from "../context.ts";
import type { Store } from "../db.ts";
import { holdsRole } from "../decisions/questions.ts";
import { isOpenMessageState } from "../messages/states.ts";
import { wakeRecipient } from "../messages/wake.ts";
import type { ProjectionRow } from "../projectionIndex.ts";
import { ReasonedStoreError, StoreError } from "../types.ts";
import { sessionWork } from "../work-records/work.ts";
import {
  identifyCaller,
  isOperator,
  rootCaller,
  type SessionActor,
  sessionOf,
} from "./identity.ts";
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

export function sessionView(roles: Registry, session: SessionRecord): SessionView {
  return {
    conversation: session.conversation,
    harness: session.harness,
    joinedAt: session.joinedAt,
    lead: crewLead(roles, session.crew)?.name === session.name,
    name: session.name,
  };
}

/**
 * The one configured crew an address names; see `resolveRecipient`. `APP` alone of an app with
 * several crews is `role-ambiguous`; an unknown app or crew is `role-unconfigured`.
 */
function configuredCrew(
  context: StoreServiceContext,
  address: string,
  options: { readonly defaultRole?: boolean } = {},
): string {
  return refusing("role-unconfigured", () =>
    resolveRecipient(context.layout.config.apps, address, {
      defaultRole: options.defaultRole === true,
    }),
  );
}

/** Write the registry, refusing `registry-conflict` when it changed since `roles` was read. */
function writeRegistry(
  context: StoreServiceContext,
  roles: Registry,
  mutate: (draft: RegistryDraft) => void,
): Registry {
  try {
    return updateRegistry(context.clock, context.layout, roles.revision, mutate);
  } catch (error) {
    if (error instanceof RevisionConflict) {
      throw new StoreError("registry-conflict");
    }
    throw error;
  }
}

/** The calling session's record, or undefined when it is not registered. */
function callerSession(
  context: StoreServiceContext,
  roles: Registry,
  session: Session,
): SessionRecord | undefined {
  try {
    const actor = identifyCaller(roles, context.env, context.layout, session) as SessionActor;
    return sessionNamed(roles, actor.session);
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

/** Move the Mistral session `name` to the calling session's conversation. */
function moveConversation(
  context: StoreServiceContext,
  roles: Registry,
  name: string,
  conversation: string,
): Registry {
  return writeRegistry(context, roles, (draft) => {
    draft.sessions.find((session) => session.name === name)!.conversation = conversation;
  });
}

/** Append a new session of `crew` for `harness` and `conversation`. */
function addSession(
  context: StoreServiceContext,
  roles: Registry,
  crew: string,
  harness: Harness,
  conversation: string,
): { readonly next: Registry; readonly name: string } {
  let name = "";
  const next = writeRegistry(context, roles, (draft) => {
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
  const crew = configuredCrew(context, address);
  if (crew !== address) {
    throw new StoreError("role-unconfigured");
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
      const roles = registry(context);
      const current = sessionWithConversation(roles, "mistral", marker.nativeId);
      const prior =
        source === "clear" && previous !== null && previous.nativeId !== marker.nativeId
          ? sessionWithConversation(roles, "mistral", previous.nativeId)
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
    if (error instanceof MistralHookError) {
      throw new StoreError(error.code);
    }
    throw error;
  }
}

/** `session end CREW`: the Mistral end hook. */
export function storeMistralEnd(context: StoreServiceContext, address: string, raw: unknown) {
  try {
    return mistralSessionEnd(context.layout, mistralHookCrew(context, address), raw);
  } catch (error) {
    if (error instanceof MistralHookError) {
      throw new StoreError(error.code);
    }
    throw error;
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
    readonly defaultRole?: boolean;
    /** The session a Mistral clear moves. */
    readonly mistralPrevious?: string;
    /** The join comes from the Mistral start hook. */
    readonly mistralHook?: boolean;
    readonly version: string;
    readonly cwd: string;
    /** Runs once the crew is known and before the join writes anything; a throw refuses it. */
    readonly prepare?: (crew: string) => void;
  },
  session = sessionOf(context.env, context.layout),
): Promise<JoinOutput> {
  if (session === null) {
    throw new StoreError("session-required");
  }
  if (!CONVERSATION_ID_PATTERN.test(session.nativeId)) {
    throw new StoreError("invalid-native-id");
  }
  const target =
    request.address === undefined
      ? null
      : configuredCrew(context, request.address, { defaultRole: request.defaultRole === true });
  if (session.role !== undefined && target !== null && target !== session.role) {
    throw new ReasonedStoreError("session-in-crew", session.role);
  }
  const roles = registry(context);
  const prepare = (crew: string): void => request.prepare?.(crew);
  const current = callerSession(context, roles, session);
  if (current !== undefined) {
    refuseOtherCrew(current, target);
    prepare(current.crew);
    return startSession(context, roles, current.name, request, {
      joined: false,
      ...(roles.cleared === undefined ? {} : { cleared: roles.cleared }),
    });
  }
  const moved =
    request.mistralPrevious === undefined
      ? undefined
      : sessionNamed(roles, request.mistralPrevious);
  if (moved !== undefined) {
    refuseOtherCrew(moved, target);
    prepare(moved.crew);
    const next = moveConversation(context, roles, moved.name, session.nativeId);
    return startSession(context, next, moved.name, request, {
      cleared: { from: moved.conversation },
      joined: false,
    });
  }
  if (target === null) {
    throw new StoreError("caller-unbound");
  }
  prepare(target);
  const { name, next } = addSession(context, roles, target, session.harness, session.nativeId);
  return startSession(context, next, name, request, { joined: true });
}

/**
 * Whether an open message of the crew waits for `session`, without a running check: one taken by it,
 * else one nobody has taken that is not sent to another session alone or a broadcast it took.
 */
function waitsFor(row: ProjectionRow, session: string): boolean {
  if (row.recipients != null) {
    return (JSON.parse(row.recipients as string) as string[]).includes(session);
  }
  return row.taken_by === session || (row.state === "sent" && (row.session ?? session) === session);
}

/**
 * The crew's counts, the session's items, those it lost since its last start and the next command,
 * as `crew join` prints them. Read before the join records the new start.
 */
function orientation(store: Store, crew: string, session: string) {
  const counts = {
    holds: store.index
      .rows("holds")
      .filter((hold) => hold.state === "active" && holdsRole(hold, crew)).length,
    inbox: store.index
      .rows("messages")
      .filter(
        (message) =>
          message.to_role === crew &&
          isOpenMessageState(message.state) &&
          waitsFor(message, session),
      ).length,
    questions: store.index
      .rows("questions")
      .filter((question) => question.role === crew && question.state === "pending").length,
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
function startSession(
  context: StoreServiceContext,
  current: Registry,
  name: string,
  request: { readonly version: string; readonly mistralHook?: boolean },
  change: { readonly joined: boolean; readonly cleared?: { readonly from: string } },
): Promise<JoinOutput> {
  // The first start hook of a Mistral session shows that its conversation exists.
  const roles =
    request.mistralHook === true && sessionNamed(current, name)!.hookedAt === undefined
      ? writeRegistry(context, current, (draft) => {
          draft.sessions.find((session) => session.name === name)!.hookedAt = context
            .clock()
            .toISOString();
        })
      : current;
  const record = sessionNamed(roles, name)!;
  return withStore(context, (store) => {
    const oriented = orientation(store, record.crew, name);
    recordSession(
      store,
      { nativeId: record.conversation, role: record.crew },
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
      session: sessionView(roles, record),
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
    readonly defaultRole?: boolean;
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
    throw new StoreError("invalid-native-id");
  }
  const harness = request.harness as Harness;
  const crew = configuredCrew(context, request.address, {
    defaultRole: request.defaultRole === true,
  });
  const roles = registry(context);
  rootCaller(context.layout, identifyCaller(roles, context.env, context.layout));
  const existing = sessionWithConversation(roles, harness, conversation);
  refuseOtherCrew(existing, crew);
  if (existing !== undefined) {
    return startSession(context, roles, existing.name, request, { joined: false });
  }
  const { name, next } = addSession(context, roles, crew, harness, conversation);
  return startSession(context, next, name, request, { joined: true });
}

/** Remove a session's wake file and wake server file. */
function removeWakeFiles(context: StoreServiceContext, name: string): void {
  for (const path of [wakeFilePath(context.layout, name), wakeServerPath(context.layout, name)]) {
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
  const roles = registry(context);
  const actor = identifyCaller(roles, context.env, context.layout);
  let name = request.name;
  if (name === undefined) {
    if (isOperator(actor)) {
      throw new StoreError("session-required");
    }
    name = (actor as SessionActor).session;
  } else if (isOperator(actor) || (actor as SessionActor).session !== name) {
    rootCaller(context.layout, actor);
  }
  const record = sessionNamed(roles, name);
  if (record === undefined) {
    throw new ReasonedStoreError("session-unknown", name);
  }
  const next = writeRegistry(context, roles, (draft) => {
    draft.sessions = draft.sessions.filter((session) => session.name !== name);
  });
  removeWakeFiles(context, name);
  const lead = crewLead(next, record.crew)?.name ?? null;
  await withStore(context, async (store) => {
    store.append({
      actor,
      key: `session.left:${name}:${store.head().seq}`,
      kind: "session.left",
      payload: { lead, role: record.crew, session: name },
    });
    await wakeRecipient(
      {
        env: context.env,
        layout: context.layout,
        store,
        ...(context.ports === undefined ? {} : { ports: context.ports }),
      },
      record.crew,
    );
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
      "invalid-native-id",
      "supply distinct canonical UUIDs for --from and --to",
    );
  }
  const roles = registry(context);
  const record = sessionNamed(roles, name);
  if (record === undefined) {
    throw new ReasonedStoreError("session-unknown", name);
  }
  if (record.harness !== "codex") {
    throw new StoreError("rebind-not-codex");
  }
  const caller = identifyCaller(roles, context.env, context.layout);
  if (
    !isOperator(caller) &&
    ((caller as SessionActor).session !== name ||
      sessionOf(context.env, context.layout)?.nativeId !== record.conversation)
  ) {
    throw new StoreError("not-owner");
  }
  const crew = record.crew;
  const key = `rebind:${to}`;
  return withStore(context, async (store) => {
    const check = () => {
      if (registry(context).revision !== roles.revision) {
        throw new StoreError("registry-conflict");
      }
      const other = sessionWithConversation(roles, "codex", to);
      if (other !== undefined && other.name !== name) {
        throw new StoreError("caller-bound");
      }
      const prior = store.event(`session.started:${key}`);
      const exact =
        prior?.kind === "session.started" &&
        prior.payload.session === name &&
        prior.payload.nativeId === to &&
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
        { nativeId: to, role: crew },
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
      if (latest?.native_id === to) {
        return Number(latest.seq);
      }
      return start().seq;
    });
    if (retrySeq !== undefined) {
      return output(roles.revision, retrySeq, true);
    }
    let reason: string | null;
    try {
      const root = realpathSync(context.layout.root);
      const cwd = realpathSync(roleWorkingDirectory(root, context.layout.config, crew));
      const codexNativeCwd = realpathSync(codexNativeDirectory(root, context.layout.config, crew));
      const client = await connectControl(
        performance.now() + 15_000,
        resolveCodexControlSocket({ env: context.env }).path,
      );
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
      const next = writeRegistry(context, roles, (draft) => {
        const target = draft.sessions.find((session) => session.name === name)!;
        target.conversation = to;
        setLineage(target, "codexResetFrom", [
          ...(target.codexResetFrom ?? []).filter((id) => id !== from),
          from,
        ]);
      });
      return output(next.revision, event.seq, false);
    });
  });
}
