// The private socket for Coordination Kit: it creates, enables, lists, names, moves, archives and
// restores the sessions of this server. The socket lies in the server's data folder, which only its
// user can open. A connection sends one JSON line and gets one back: {"ok":true,...} or
// {"ok":false,"error"}.
//
//   {"op":"create","project","folder","name","workspaceRoot"}
//                                               {"session","deferred":true}: a model-null session
//                                               with pending trusted root metadata. A request without
//                                               a canonical workspaceRoot is refused. The optional
//                                               "model" is MODEL or PROVIDER/MODEL, else the project
//                                               or server default; refused without one. The optional
//                                               "thinking" is the level, else that of the default
//                                               model, else medium. A new project lies in the optional
//                                               absolute "projectFolder", else in FOLDER. Duplicate
//                                               session names and root mismatches are refused before
//                                               Project or SessionWorkspace creation.
//   {"op":"enable","session"}                  completes deferred creation from present valid
//                                               metadata and AgentKind state; idempotent when enabled.
//                                               Missing, empty, unknown or invalid metadata is refused.
//   {"op":"defaults","project","folder"}        sets the optional "model" and "thinking" in the
//                                               Session defaults of the project PROJECT, whose folder
//                                               is in the workspace of FOLDER
//   {"op":"list","sessions":[ID...]}            {"sessions":[{"session","name","state"}]}, the state
//                                               idle, working, archived or missing
//   {"op":"name","session","name"}
//   {"op":"move","session","folder"}            the session works in FOLDER from its next turn when
//                                               FOLDER belongs to its create-time metadata root. Every
//                                               cross-root move is refused with manual remove/recreate
//                                               guidance; root metadata is never moved separately.
//   {"op":"archive","session"}                  stops its turn first
//   {"op":"restore","session"}
import { randomBytes } from "node:crypto";
import { lstatSync, unlinkSync } from "node:fs";
import { chmod, lstat, rename as renameFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";

import {
  ArchivedList,
  awaitWithContext,
  checkValue,
  type Context,
  contribute,
  idOf,
  type ListOf,
  type PersonId,
  type PiRoamPrincipal,
  type RefState,
  SelectionList,
  type SessionId,
  sessionOf,
  sleep,
  type ThingId,
  ThingsList,
  until,
  untilAborted,
  type Watchable,
  withAbortSignal,
  type WithTicks,
  withTicks,
  Workspace,
  WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import {
  makeThing,
  makeWorkspace,
  OneThing,
  People,
  ServerRuntime,
  Things,
} from "@earendil-works/pi-roam/v1/server";
import { nearestDefaults } from "@earendil-works/pi-roam/v1/server/sessions";
import { AgentKind, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";

import {
  type CoordinationRoot,
  CoordinationRootKind,
  CoordinationRootName,
  readCoordinationRoot,
  sameCoordinationRootModel,
  validateCoordinationRoot,
} from "./contract.ts";
import {
  type CurrentWatch,
  readCompleteList,
  withCurrentWatch,
  withLiveReference,
} from "./currentWatch.ts";
import { setDefaults } from "./defaults.ts";
import { coordinationKitPlugin } from "./plugin.ts";
import { canonicalFolder, canonicalWorkspaceRoot, workspaceRoot } from "./root.ts";

const MAX_REQUEST = 64 * 1024;
const REQUEST_MS = 60_000;
const STOP_MS = 10_000;

/** The thing of each session that holds its folder. Its parent is the session. */
export const Agents = coordinationKitPlugin.selection("agents", {
  depth: "everything",
  kinds: [AgentKind],
  sort: [],
});

export const Projects = coordinationKitPlugin.selection("projects", {
  depth: "everything",
  kinds: [Project],
  sort: [],
});

/** The exact full context required by nearestDefaults, derived from its public signature. */
type Root = Parameters<typeof nearestDefaults>[1];
type Request = Record<string, unknown>;
/** Root options derived from the actual host root method, preserving its principal exactly. */
type SocketRootOptions = NonNullable<Parameters<ServerRuntime["host"]["root"]>[2]>;
/** The exact facet host accepted by contribute, with its principal and capabilities. */
type SocketFacetHost = Parameters<typeof contribute>[0];

/** The host entry used by the socket and by internal behavioural operation tests. */
export type SocketOperationHost = {
  root<T>(fn: (ctx: Root) => Promise<T>, context: Context, options?: SocketRootOptions): Promise<T>;
};

type OperationScope = {
  readonly host: SocketOperationHost;
  readonly context: Context;
};
type OwnerPrincipal = Extract<PiRoamPrincipal, { kind: "person" }>;
type Operation = (request: Request, ctx: Root, scope: OperationScope) => Promise<object>;
type ProjectMatch = {
  readonly model: ModelChoice | null;
  readonly workspace: WorkspaceId;
};

const text = (request: Request, key: string): string => {
  const value = request[key];
  if (typeof value !== "string" || value === "") {
    throw new Error(`${key} must be a non-empty string`);
  }
  return value;
};

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type ValidatedWorkspaceInfo = {
  readonly present: boolean;
  readonly parent: WorkspaceId | null;
  readonly name: string | null;
};

/**
 * Check a parent ID with the public schema, without a brand cast. Pi uses a null parent, not the
 * empty PI_WORKSPACE parameter sentinel, so an empty parent is malformed here.
 */
function isValidWorkspaceId(value: unknown): value is WorkspaceId {
  return (
    typeof value === "string" && value.length > 0 && checkValue(WorkspaceId, value) === undefined
  );
}

/** Validate the runtime fields consumed from the first-current Workspace.info value. */
function validateWorkspaceInfo(value: unknown, session: WorkspaceId): ValidatedWorkspaceInfo {
  const label = `session ${session} Workspace info`;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} is missing or malformed: expected an object`);
  }
  const present = "present" in value ? value.present : undefined;
  const parent = "parent" in value ? value.parent : undefined;
  const name = "name" in value ? value.name : undefined;
  if (!Object.hasOwn(value, "present") || typeof present !== "boolean") {
    throw new Error(`${label} is missing or malformed: present must be a boolean`);
  }
  if (!Object.hasOwn(value, "parent") || !(parent === null || isValidWorkspaceId(parent))) {
    throw new Error(
      `${label} is missing or malformed: parent must be null or a valid workspace ID`,
    );
  }
  if (!Object.hasOwn(value, "name") || !(name === null || typeof name === "string")) {
    throw new Error(`${label} is missing or malformed: name must be null or a string`);
  }
  return { name, parent, present };
}

function requirePresentWorkspaceInfo(info: ValidatedWorkspaceInfo, session: WorkspaceId): void {
  if (!info.present) {
    throw new Error(
      `session ${session} does not exist or is archived: Workspace info is missing or not present`,
    );
  }
}

function requireArchiveParent(info: ValidatedWorkspaceInfo, session: WorkspaceId): WorkspaceId {
  requirePresentWorkspaceInfo(info, session);
  if (info.parent === null) {
    throw new Error(
      `session ${session} does not exist or is archived: Workspace info has no parent`,
    );
  }
  return info.parent;
}

function archiveParentChanged(session: WorkspaceId): Error {
  return new Error(
    `session ${session} does not exist or is archived: Workspace info parent changed before archive`,
  );
}

function referenceStateError(label: string, state: RefState): Error {
  if (state.kind === "failed") {
    return new Error(`${label} failed; metadata is not current`, { cause: state.cause.error });
  }
  if (state.kind === "ended") {
    return new Error(`${label} ended; metadata is not current`, { cause: state.error });
  }
  return new Error(`${label} is ${state.kind}; metadata is not current`);
}

function requireLiveState(label: string, state: RefState): void {
  if (state.kind !== "live") {
    throw referenceStateError(label, state);
  }
}

function stablePageValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stablePageValue);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, stablePageValue(entry)]),
    );
  }
  return value;
}

/** Identify every row and its order so idle and repeated pages cannot pass as advancement. */
function completePageKey<T>(page: ListOf<T>): string {
  const key = JSON.stringify(stablePageValue(page.rows));
  if (key === undefined) {
    throw new Error("list page is not serialisable");
  }
  return key;
}

/** The confirmed canonical Coordination Kit root containing FOLDER. Lookup failures propagate. */
function requiredWorkspaceRoot(folder: string): string {
  const root = workspaceRoot(folder);
  if (root === null) {
    throw new Error(`no Coordination Kit root contains ${folder}`);
  }
  return canonicalWorkspaceRoot(root);
}

/** The rows of the registered selection NAME that are not archived, wherever they are. */
export async function liveRows({ name }: { readonly name: string }, ctx: Root) {
  const things = await ctx.get(Things, {});
  const selection = await ctx.get(SelectionList, {
    screen: `${coordinationKitPlugin.id("socket")}-${randomBytes(6).toString("hex")}`,
    selection: name,
    workspace: await things.pi({}, ctx),
  });
  return readCompleteList((child) => selection.list.watch(child), ctx, {
    label: `selection ${name}`,
    more: (child) => selection.more(child),
    pageKey: completePageKey,
    reference: selection.state,
    timeoutMs: REQUEST_MS,
  });
}

/**
 * The model that NAMED, `MODEL` or `PROVIDER/MODEL`, names among those that new sessions in
 * WORKSPACE are offered. The provider is its name on the server's page, in any case, or its ID.
 */
async function offeredModel(
  named: string,
  workspace: WorkspaceId,
  ctx: Root,
): Promise<Pick<ModelChoice, "model" | "provider">> {
  const offered = withTicks(await ctx.get(SessionModels, { agents: "new", workspace }), "worker");
  if (!offered) {
    throw new Error("the server does not list its models");
  }
  // Completion is only a readiness wait. The rows used below come from the list method call.
  await until(offered.complete, (complete) => complete, ctx);
  const matches = (await offered.list({}, ctx)).flatMap(
    ({ models, name, provider, providerName }) =>
      models
        .filter(
          ({ model }) =>
            model === named ||
            [name, provider, providerName].some(
              (each) =>
                named.endsWith(`/${model}`) &&
                named.slice(0, -model.length - 1).toLowerCase() === each.toLowerCase(),
            ),
        )
        .map(({ model }) => ({ choice: { model, provider }, label: `${name}/${model}` })),
  );
  const [match, other] = matches;
  if (!match) {
    throw new Error(`no provider of the server offers the model ${named}`);
  }
  if (other) {
    const labels = matches.map(({ label }) => label).join(", ");
    throw new Error(`several providers offer the model ${named}: ${labels}`);
  }
  return match.choice;
}

/** The live projects, wherever they are. */
const projects = async (ctx: Root) =>
  (await liveRows(Projects, ctx)).map(({ name, parent, row }) => ({
    name,
    parent,
    workspace: row as WorkspaceId,
  }));

/**
 * The project NAME below PI at the authoritative root. Null and failed lookups refuse, a confirmed
 * different root is skipped, and several projects matching the authoritative root are ambiguous.
 */
async function findProject(
  name: string,
  pi: WorkspaceId,
  ctx: Root,
  authoritativeRoot: string,
  machine: MachineId,
): Promise<ProjectMatch | undefined> {
  let found: ProjectMatch | undefined;
  for (const row of await projects(ctx)) {
    if (row.name !== name || row.parent !== pi) {
      continue;
    }
    // eslint-disable-next-line no-await-in-loop -- Keep project checks in list order for deterministic refusals.
    const { location, model } = await nearestDefaults(row.workspace, ctx);
    if (location?.kind === "folder" && location.location.machine !== machine) {
      continue;
    }
    if (location?.kind === "scratch" && location.machine !== machine) {
      continue;
    }
    const root =
      location?.kind === "folder" ? requiredWorkspaceRoot(location.location.folder) : null;
    if (root === null) {
      throw new Error(`project ${name} has no confirmed Coordination Kit root`);
    }
    if (root !== authoritativeRoot) {
      continue;
    }
    if (found !== undefined) {
      throw new Error(`several projects named ${name} have root ${authoritativeRoot}`);
    }
    found = { model, workspace: row.workspace };
  }
  return found;
}

/**
 * Refuse NAME if any live or archived direct session child of PROJECT has it. The owner's Admin
 * path makes both public lists complete. Every page is read, and stale or incomplete reads throw.
 */
async function refuseDuplicateSession(
  project: WorkspaceId,
  name: string,
  owner: OwnerPrincipal,
  scope: OperationScope,
): Promise<void> {
  await scope.host.root(
    async (ctx) => {
      const place = await ctx.get(Workspace, { workspace: project });
      await readCompleteList(
        (child) => place.children.watch(child),
        ctx,
        {
          label: "project children",
          pageKey: completePageKey,
          reference: place.state,
          timeoutMs: REQUEST_MS,
        },
        async (rows) => {
          if (rows.some((row) => row.kind === SessionWorkspace.name && row.name === name)) {
            throw new Error(`session name ${name} already exists in project ${project}`);
          }
        },
      );
      const archived = await ctx.get(ArchivedList, {
        screen: `${coordinationKitPlugin.id("socket")}-${randomBytes(6).toString("hex")}`,
        workspace: project,
      });
      await readCompleteList(
        (child) => archived.list.watch(child),
        ctx,
        {
          label: "archived project children",
          more: (child) => archived.more(child),
          pageKey: completePageKey,
          reference: archived.state,
          timeoutMs: REQUEST_MS,
        },
        async (rows) => {
          if (
            rows.some(
              (row) =>
                row.parent === project && row.kind === SessionWorkspace.name && row.name === name,
            )
          ) {
            throw new Error(`session name ${name} already exists in project ${project}`);
          }
        },
      );
    },
    scope.context,
    { principal: owner },
  );
}

async function archiveUnconfirmedSession(
  parent: WorkspaceId,
  session: WorkspaceId,
  ctx: Root,
): Promise<void> {
  const above = withTicks(await ctx.get(Workspace, { workspace: parent }), "move");
  if (!above) {
    throw new Error("the server cannot archive the unconfirmed session");
  }
  await above.archiveWorkspace({ archived: true, workspace: session }, ctx);
}

async function create(request: Request, ctx: Root, scope: OperationScope) {
  const requestedFolder = text(request, "folder");
  const name = text(request, "name");
  const project = text(request, "project");
  // The folder of a project that this request makes; an existing project keeps its own.
  const requestedProjectFolder =
    request.projectFolder === undefined ? undefined : text(request, "projectFolder");
  if (requestedProjectFolder !== undefined && !isAbsolute(requestedProjectFolder)) {
    throw new Error("projectFolder must be an absolute path");
  }
  const folder = canonicalFolder(requestedFolder);
  const projectFolder =
    requestedProjectFolder === undefined ? folder : canonicalFolder(requestedProjectFolder);
  // Null here validates only the path. The selected pending model is confirmed after the make.
  const authoritativeRoot = validateCoordinationRoot({
    model: null,
    workspaceRoot: text(request, "workspaceRoot"),
  }).workspaceRoot;
  const folderRoot = requiredWorkspaceRoot(folder);
  if (folderRoot !== authoritativeRoot) {
    throw new Error(`folder root ${folderRoot} does not match workspaceRoot ${authoritativeRoot}`);
  }
  const things = await ctx.get(Things, {});
  const pi = await things.pi({}, ctx);
  const owner = await (await ctx.get(People, {})).owner({}, ctx);
  const by: { readonly kind: "person"; readonly person: PersonId } = {
    kind: "person",
    person: owner.person,
  };
  const principal: OwnerPrincipal = {
    kind: "person",
    name: owner.name,
    person: owner.person,
  };
  // ThisDevice is the server's machine identity, not mutable session metadata. Reuse this one
  // identity for project selection and creation within the operation.
  const machine = (await ctx.get(OneThing, { kind: ThisDevice.name })).thing.value as MachineId;
  const found = await findProject(project, pi, ctx, authoritativeRoot, machine);
  if (found !== undefined) {
    await refuseDuplicateSession(found.workspace, name, principal, scope);
  } else {
    const root = requiredWorkspaceRoot(projectFolder);
    if (root !== authoritativeRoot) {
      throw new Error(
        `projectFolder root ${root} does not match workspaceRoot ${authoritativeRoot}`,
      );
    }
  }
  // A project keeps the default model of the time when it was made, which can be none. A session
  // without a model takes its inputs and never answers.
  const preset = found?.model ?? (await nearestDefaults(pi, ctx)).model;
  const model =
    request.model === undefined
      ? preset
      : {
          ...(await offeredModel(text(request, "model"), found?.workspace ?? pi, ctx)),
          thinking: preset?.thinking ?? ("medium" as const),
        };
  if (!model) {
    throw new Error(
      "the server has no default model: sign in to a provider and choose a model in its Session defaults",
    );
  }
  const choice =
    request.thinking === undefined
      ? model
      : { ...model, thinking: text(request, "thinking") as ModelChoice["thinking"] };
  const workspace =
    found?.workspace ??
    (
      await makeWorkspace(
        things,
        Project,
        { by, input: { folder: projectFolder }, name: project, workspace: pi },
        ctx,
      )
    ).workspace;
  const made = await makeWorkspace(
    things,
    SessionWorkspace,
    {
      by,
      // The user can have moved the project to another folder.
      input: {
        location: { kind: "folder", location: { folder, machine } },
        model: null,
      },
      name,
      workspace,
    },
    ctx,
  );
  const session = sessionOf(made.workspace);
  try {
    await makeThing(
      things,
      CoordinationRootKind,
      {
        by,
        input: { model: choice, workspaceRoot: authoritativeRoot },
        name: CoordinationRootName,
        workspace: made.workspace,
      },
      ctx,
    );
    const pending = await readCoordinationRoot(ctx, made.workspace, REQUEST_MS);
    if (
      pending.workspaceRoot !== authoritativeRoot ||
      !sameCoordinationRootModel(pending.model, choice)
    ) {
      throw new Error("Coordination Kit root metadata was not confirmed");
    }
    return { deferred: true, session };
  } catch (error) {
    let cleanup: unknown;
    let cleanupFailed = false;
    try {
      await archiveUnconfirmedSession(workspace, made.workspace, ctx);
    } catch (failure) {
      cleanup = failure;
      cleanupFailed = true;
    }
    if (cleanupFailed) {
      throw new Error(
        `${errorDetail(error)}; archiving the unconfirmed session also failed: ${errorDetail(cleanup)}`,
        { cause: error },
      );
    }
    throw error;
  }
}

function recoveryError(session: WorkspaceId, state: string, error: unknown): Error {
  return new Error(
    `session ${session} ${state}: ${errorDetail(error)}. Permanently remove the session from Pi Roam, ` +
      "clean any registry membership with coordination-kit session remove, then recreate it " +
      "with coordination-kit session start.",
    { cause: error },
  );
}

async function readEnabledMetadata(session: WorkspaceId, ctx: Root) {
  const metadata = await readCoordinationRoot(ctx, session, REQUEST_MS);
  if (metadata.model !== null) {
    throw new Error("Coordination Kit root creation is still pending");
  }
  return metadata;
}

/** Require enabled metadata, with manual recovery for every metadata failure. */
async function enabledRoot(session: WorkspaceId, ctx: Root) {
  try {
    return await readEnabledMetadata(session, ctx);
  } catch (error) {
    throw recoveryError(session, "is not enabled", error);
  }
}

async function agentAt(session: WorkspaceId, ctx: Root) {
  const row = (await liveRows(Agents, ctx)).find(({ parent }) => parent === session);
  if (!row) {
    throw new Error(`session ${session} does not exist or is archived`);
  }
  return ctx.get(AgentKind.contract, {
    thing: row.row as ThingId,
    workspace: row.parent as WorkspaceId,
  } as never);
}

type AgentReference = Awaited<ReturnType<typeof agentAt>>;

function requireLiveAgent(agent: AgentReference, session: WorkspaceId): void {
  const state = agent.state.value;
  if (state.kind === "failed") {
    throw state.cause.error;
  }
  if (state.kind === "ended") {
    throw state.error;
  }
  requireLiveState(`session ${session} AgentKind`, state);
}

/** Read one AgentKind member through a current watch, retaining its actual failure causes. */
async function withAgentMember<T, R>(
  agent: AgentReference,
  member: Watchable<T>,
  session: WorkspaceId,
  label: string,
  ctx: Context,
  use: (current: CurrentWatch<T>, operationContext: Context) => Promise<R>,
): Promise<R> {
  requireLiveAgent(agent, session);
  let callbackFailed = false;
  let callbackError: unknown;
  try {
    return await withCurrentWatch(
      (child) => member.watch(child),
      ctx,
      {
        label: `session ${session} AgentKind ${label}`,
        reference: agent.state,
        timeoutMs: REQUEST_MS,
      },
      async (current, operationContext) => {
        try {
          return await use(current, operationContext);
        } catch (error) {
          callbackFailed = true;
          callbackError = error;
          throw error;
        }
      },
    );
  } catch (error) {
    const state = agent.state.value;
    if (state.kind === "failed") {
      throw state.cause.error;
    }
    if (state.kind === "ended") {
      throw state.error;
    }
    // Preserve caller errors, but do not hide a helper's actual cause behind its wrapper.
    if (callbackFailed && error === callbackError) {
      throw callbackError;
    }
    if (error instanceof Error && error.cause !== undefined) {
      throw error.cause;
    }
    throw error;
  }
}

async function readAgentModel(
  agent: AgentReference,
  session: WorkspaceId,
  ctx: Context,
): Promise<ModelChoice | null> {
  return withAgentMember(agent, agent.model, session, "model", ctx, async (current) => {
    const model = current.value;
    current.assertCurrent();
    return model;
  });
}

type LiveEnabled = {
  readonly metadata: CoordinationRoot;
  readonly agent: AgentReference;
  readonly model: NonNullable<ModelChoice>;
  readonly current: CurrentWatch<ModelChoice | null>;
};

/** Require enabled metadata and hold a current AgentKind model through USE. */
async function liveEnabledRoot<R>(
  session: WorkspaceId,
  ctx: Root,
  use: (enabled: LiveEnabled, operationContext: Context) => Promise<R>,
  options: { readonly recoverUseErrors?: boolean } = {},
): Promise<R> {
  let useFailed = false;
  try {
    const metadata = await readEnabledMetadata(session, ctx);
    const agent = await agentAt(session, ctx);
    requireLiveAgent(agent, session);
    return await withAgentMember(
      agent,
      agent.model,
      session,
      "model",
      ctx,
      async (current, operationContext) => {
        const model = current.value;
        current.assertCurrent();
        if (model === null) {
          throw new Error("AgentKind model is null");
        }
        requireLiveAgent(agent, session);
        current.assertCurrent();
        let result: R;
        try {
          result = await use({ agent, current, metadata, model }, operationContext);
        } catch (error) {
          useFailed = true;
          throw error;
        }
        current.assertCurrent();
        return result;
      },
    );
  } catch (error) {
    if (useFailed && (!options.recoverUseErrors || ctx.abortSignal?.aborted === true)) {
      throw error;
    }
    throw recoveryError(session, "is not live and enabled", error);
  }
}

async function markRootEnabled(
  session: WorkspaceId,
  metadata: CoordinationRoot,
  agent: AgentReference,
  ctx: Root,
): Promise<void> {
  const expected = metadata.model;
  if (expected === null) {
    throw new Error("Coordination Kit root creation is not pending");
  }
  await withAgentMember(
    agent,
    agent.model,
    session,
    "model",
    ctx,
    async (agentModel, agentContext) => {
      const currentModel = agentModel.value;
      agentModel.assertCurrent();
      if (currentModel === null || !sameCoordinationRootModel(currentModel, expected)) {
        throw new Error(`session ${session} has a different AgentKind model`);
      }
      agentModel.assertCurrent();
      const things = await ctx.get(ThingsList, {
        from: "here",
        kind: CoordinationRootKind.name,
        workspace: session,
      });
      agentModel.assertCurrent();
      const label = "Coordination Kit root list";
      return withCurrentWatch(
        (child) => things.list.watch(child),
        agentContext,
        { label, reference: things.state, timeoutMs: REQUEST_MS },
        async (listed, listContext) => {
          const current = listed.value;
          listed.assertCurrent();
          agentModel.assertCurrent();
          // A page is not an existence proof, even when its visible rows look valid.
          if (current.moreAfter !== false) {
            throw new Error(
              "Coordination Kit root metadata list is incomplete or paged; legacy sessions are unsupported",
            );
          }
          const rows = current.rows;
          // Caller filtering can hide another row; this manages the visible row, not a uniqueness proof.
          if (rows.length === 0) {
            throw new Error("Coordination Kit root metadata is not visible");
          }
          if (rows.length !== 1) {
            throw new Error("Coordination Kit root metadata has multiple visible rows");
          }
          const row = rows[0]!;
          if (
            row.hidden ||
            row.name !== CoordinationRootName ||
            !row.available ||
            !row.letIn ||
            row.blocked !== null
          ) {
            throw new Error("Coordination Kit root metadata is unavailable");
          }
          const thing = idOf(CoordinationRootKind, row);
          if (thing === undefined) {
            throw new Error("Coordination Kit root metadata has the wrong kind");
          }
          listed.assertCurrent();
          agentModel.assertCurrent();
          const reference = await ctx.get(CoordinationRootKind.contract, {
            thing,
            workspace: session,
          });
          listed.assertCurrent();
          agentModel.assertCurrent();
          return withLiveReference(
            reference.state,
            listContext,
            { label: "Coordination Kit root metadata", timeoutMs: REQUEST_MS },
            async (live, rootContext) => {
              const read = withTicks(reference, "read");
              if (read === undefined) {
                throw new Error("Coordination Kit root metadata is not readable");
              }
              live.assertCurrent();
              listed.assertCurrent();
              agentModel.assertCurrent();
              // Close both member watches before markEnabled changes the root model.
              await withCurrentWatch(
                (child) => read.workspaceRoot.watch(child),
                rootContext,
                {
                  label: "Coordination Kit root workspaceRoot",
                  timeoutMs: REQUEST_MS,
                },
                async (workspace, workspaceContext) =>
                  withCurrentWatch(
                    (child) => read.model.watch(child),
                    workspaceContext,
                    { label: "Coordination Kit root model", timeoutMs: REQUEST_MS },
                    async (model) => {
                      workspace.assertCurrent();
                      model.assertCurrent();
                      live.assertCurrent();
                      listed.assertCurrent();
                      agentModel.assertCurrent();
                      const candidate = validateCoordinationRoot({
                        model: model.value,
                        workspaceRoot: workspace.value,
                      });
                      if (
                        candidate.workspaceRoot !== metadata.workspaceRoot ||
                        !sameCoordinationRootModel(candidate.model, expected)
                      ) {
                        throw new Error("Coordination Kit root metadata changed before enable");
                      }
                      workspace.assertCurrent();
                      model.assertCurrent();
                      live.assertCurrent();
                      listed.assertCurrent();
                      agentModel.assertCurrent();
                    },
                  ),
              );
              live.assertCurrent();
              listed.assertCurrent();
              agentModel.assertCurrent();
              const manage = withTicks(reference, "manage");
              if (!manage) {
                throw new Error("Coordination Kit root metadata is not manageable");
              }
              requireLiveAgent(agent, session);
              await manage.markEnabled({ model: expected }, rootContext);
              live.assertCurrent();
              listed.assertCurrent();
              agentModel.assertCurrent();
              requireLiveAgent(agent, session);
            },
          );
        },
      );
    },
  );
}

async function enable(request: Request, ctx: Root) {
  const session = text(request, "session") as WorkspaceId;
  const metadata = await readCoordinationRoot(ctx, session, REQUEST_MS);
  const agent = await agentAt(session, ctx);
  requireLiveAgent(agent, session);
  const current = await readAgentModel(agent, session, ctx);
  const expected = metadata.model;
  if (expected === null) {
    if (current === null) {
      throw new Error(`session ${session} has enabled metadata but no AgentKind model`);
    }
    requireLiveAgent(agent, session);
    return {};
  }
  if (current !== null && !sameCoordinationRootModel(current, expected)) {
    throw new Error(`session ${session} has a different AgentKind model`);
  }
  if (current === null) {
    const configure = withTicks(agent, "configure");
    if (!configure) {
      throw new Error(`session ${session} cannot be configured`);
    }
    requireLiveAgent(agent, session);
    // The model watch must close before setModel publishes its new value.
    await configure.setModel({ model: expected }, ctx);
    requireLiveAgent(agent, session);
    const confirmed = await readAgentModel(agent, session, ctx);
    requireLiveAgent(agent, session);
    if (!sameCoordinationRootModel(confirmed, expected)) {
      throw new Error(`session ${session} enabled state was not confirmed`);
    }
  }
  await markRootEnabled(session, metadata, agent, ctx);
  requireLiveAgent(agent, session);
  const enabled = await readCoordinationRoot(ctx, session, REQUEST_MS);
  requireLiveAgent(agent, session);
  await withAgentMember(agent, agent.model, session, "model", ctx, async (currentModel) => {
    const model = currentModel.value;
    currentModel.assertCurrent();
    if (
      enabled.workspaceRoot !== metadata.workspaceRoot ||
      enabled.model !== null ||
      !sameCoordinationRootModel(model, expected)
    ) {
      throw new Error(`session ${session} enabled state was not confirmed`);
    }
    currentModel.assertCurrent();
  });
  return {};
}

async function defaults(request: Request, ctx: Root) {
  const folder = text(request, "folder");
  const project = text(request, "project");
  const pi = await (await ctx.get(Things, {})).pi({}, ctx);
  const machine = (await ctx.get(OneThing, { kind: ThisDevice.name })).thing.value as MachineId;
  const root = requiredWorkspaceRoot(canonicalFolder(folder));
  const found = await findProject(project, pi, ctx, root, machine);
  if (!found) {
    throw new Error(`the server has no project ${project} for this workspace`);
  }
  const change = {
    ...(request.model === undefined
      ? {}
      : { model: await offeredModel(text(request, "model"), found.workspace, ctx) }),
    ...(request.thinking === undefined
      ? {}
      : { thinking: text(request, "thinking") as ModelChoice["thinking"] }),
  };
  await setDefaults(found.workspace, folder, change, ctx);
  return {};
}

async function list(request: Request, ctx: Root) {
  const { sessions } = request;
  if (!Array.isArray(sessions) || !sessions.every((id) => typeof id === "string")) {
    throw new Error("sessions must be an array of session IDs");
  }
  if (sessions.length === 0) {
    return { sessions: [] };
  }
  const things = await ctx.get(Things, {});
  const known = await things.archivedOf({ workspaces: sessions as WorkspaceId[] }, ctx);
  const archived = new Map<string, boolean>(known.map((row) => [row.workspace, row.archived]));
  const live = known.filter((row) => !row.archived).map((row) => row.workspace);
  const facts = new Map(
    (live.length === 0 ? [] : await things.factsOf({ rows: live }, ctx)).map((row) => [
      row.row as string,
      row.attention,
    ]),
  );
  return {
    sessions: await Promise.all(
      (sessions as WorkspaceId[]).map(async (session) => {
        if (!archived.has(session)) {
          return { name: null, session, state: "missing" };
        }
        if (archived.get(session)) {
          await enabledRoot(session, ctx);
          return { name: null, session, state: "archived" };
        }
        return liveEnabledRoot(session, ctx, async ({ agent, current }, operationContext) => {
          const workspace = await ctx.get(Workspace, { workspace: session });
          current.assertCurrent();
          return withCurrentWatch(
            (child) => workspace.info.watch(child),
            operationContext,
            {
              label: `session ${session} Workspace info`,
              reference: workspace.state,
              timeoutMs: REQUEST_MS,
            },
            async (infoCurrent) => {
              const info = validateWorkspaceInfo(infoCurrent.value, session);
              infoCurrent.assertCurrent();
              current.assertCurrent();
              requireLiveAgent(agent, session);
              requirePresentWorkspaceInfo(info, session);
              const state = facts.get(session) === "working" ? "working" : "idle";
              infoCurrent.assertCurrent();
              current.assertCurrent();
              return { name: info.present ? info.name : null, session, state };
            },
          );
        });
      }),
    ),
  };
}

async function rename(request: Request, ctx: Root) {
  const workspace = text(request, "session") as WorkspaceId;
  return liveEnabledRoot(workspace, ctx, async ({ agent, current }, operationContext) => {
    const held = withTicks(await ctx.get(Workspace, { workspace }), "rename");
    current.assertCurrent();
    requireLiveAgent(agent, workspace);
    if (!held) {
      throw new Error(`session ${workspace} cannot be renamed`);
    }
    current.assertCurrent();
    await held.setName({ name: text(request, "name") }, operationContext);
    current.assertCurrent();
    requireLiveAgent(agent, workspace);
    current.assertCurrent();
    return {};
  });
}

function crossRootMove(
  session: WorkspaceId,
  currentRoot: string,
  destinationRoot: string | null,
  folder: string,
): Error {
  const target = destinationRoot ?? `${folder} (no confirmed Coordination Kit root)`;
  return new Error(
    `session ${session} cannot move from ${currentRoot} to ${target}. ` +
      "Root metadata is create-time authoritative. Permanently remove the session from Pi Roam, " +
      "clean any registry membership with coordination-kit session remove, then recreate it with " +
      "coordination-kit session start at the destination root.",
  );
}

/** Move within the create-time metadata root, or refuse every cross-root move before mutation. */
async function move(request: Request, ctx: Root) {
  const session = text(request, "session") as WorkspaceId;
  const folder = canonicalFolder(text(request, "folder"));
  return liveEnabledRoot(session, ctx, async ({ agent, current, metadata }, operationContext) => {
    const located = workspaceRoot(folder);
    const destination = located === null ? null : canonicalWorkspaceRoot(located);
    if (destination !== metadata.workspaceRoot) {
      throw crossRootMove(session, metadata.workspaceRoot, destination, folder);
    }
    current.assertCurrent();
    const one = await ctx.get(OneThing, { kind: ThisDevice.name });
    current.assertCurrent();
    // ThisDevice is the operation's stable machine identity, rather than mutable session data.
    const machine = one.thing.value as MachineId;
    requireLiveAgent(agent, session);
    const preparation = await withAgentMember(
      agent,
      agent.location,
      session,
      "location",
      operationContext,
      async (location, locationContext) => {
        const now = location.value;
        location.assertCurrent();
        current.assertCurrent();
        if (now !== null && now.machine !== machine) {
          throw new Error(`session ${session} works on another machine`);
        }
        const currentFolder = now === null ? null : canonicalFolder(now.folder);
        if (currentFolder === folder) {
          location.assertCurrent();
          current.assertCurrent();
          requireLiveAgent(agent, session);
          return null;
        }
        const held = withTicks(agent, "configure");
        location.assertCurrent();
        current.assertCurrent();
        requireLiveAgent(agent, session);
        if (!held) {
          throw new Error(`session ${session} cannot be moved`);
        }
        const conversation = await withAgentMember(
          agent,
          agent.main,
          session,
          "main",
          locationContext,
          async (main) => {
            const value = main.value;
            main.assertCurrent();
            location.assertCurrent();
            current.assertCurrent();
            requireLiveAgent(agent, session);
            return value;
          },
        );
        location.assertCurrent();
        current.assertCurrent();
        requireLiveAgent(agent, session);
        return { conversation, held };
      },
    );
    current.assertCurrent();
    requireLiveAgent(agent, session);
    if (preparation === null) {
      return {};
    }
    current.assertCurrent();
    requireLiveAgent(agent, session);
    // Location and main watches close before moveLocation publishes a new location.
    await preparation.held.moveLocation(
      {
        location: { folder, machine },
        ...(preparation.conversation === null ? {} : { conversation: preparation.conversation }),
      },
      operationContext,
    );
    current.assertCurrent();
    requireLiveAgent(agent, session);
    current.assertCurrent();
    return {};
  });
}

type WorkspaceMove = NonNullable<WithTicks<typeof Workspace, ["move"]>>;

async function moveArchive(
  parent: WorkspaceId,
  workspace: WorkspaceId,
  archived: boolean,
  ctx: Root,
  above?: WorkspaceMove,
) {
  const held = above ?? withTicks(await ctx.get(Workspace, { workspace: parent }), "move");
  if (!held) {
    throw new Error(`session ${workspace} cannot be archived or restored`);
  }
  await held.archiveWorkspace({ archived, workspace }, ctx);
  return {};
}

async function archive(request: Request, ctx: Root) {
  const session = text(request, "session") as SessionId & WorkspaceId;
  const things = await ctx.get(Things, {});
  const workspace = await ctx.get(Workspace, { workspace: session });
  const initialParent = await withCurrentWatch(
    (child) => workspace.info.watch(child),
    ctx,
    {
      label: `session ${session} Workspace info`,
      reference: workspace.state,
      timeoutMs: REQUEST_MS,
    },
    async (infoCurrent, operationContext) => {
      const info = validateWorkspaceInfo(infoCurrent.value, session);
      infoCurrent.assertCurrent();
      const parent = requireArchiveParent(info, session);
      const working = async () => {
        const rows = await things.factsOf({ rows: [session] }, operationContext);
        infoCurrent.assertCurrent();
        return rows[0]?.attention === "working";
      };
      if (await working()) {
        infoCurrent.assertCurrent();
        const control = await ctx.get(SessionControl, { session });
        infoCurrent.assertCurrent();
        // A turn that only its worker's end cuts off would go on after a restore.
        await control.stop({}, operationContext);
        infoCurrent.assertCurrent();
        // eslint-disable-next-line no-await-in-loop -- Poll the stopping turn serially before archiving.
        for (const end = Date.now() + STOP_MS; await working();) {
          infoCurrent.assertCurrent();
          if (Date.now() > end) {
            throw new Error(`session ${session} still works after a stop`);
          }
          // eslint-disable-next-line no-await-in-loop -- Wait between serial stop polls.
          await sleep(100, operationContext);
          infoCurrent.assertCurrent();
        }
      }
      infoCurrent.assertCurrent();
      return parent;
    },
  );
  const target = await withCurrentWatch(
    (child) => workspace.info.watch(child),
    ctx,
    {
      label: `session ${session} Workspace info`,
      reference: workspace.state,
      timeoutMs: REQUEST_MS,
    },
    async (infoCurrent) => {
      const info = validateWorkspaceInfo(infoCurrent.value, session);
      infoCurrent.assertCurrent();
      const parent = requireArchiveParent(info, session);
      if (parent !== initialParent) {
        throw archiveParentChanged(session);
      }
      const above = withTicks(await ctx.get(Workspace, { workspace: parent }), "move");
      const currentInfo = validateWorkspaceInfo(infoCurrent.value, session);
      infoCurrent.assertCurrent();
      const currentParent = requireArchiveParent(currentInfo, session);
      if (currentParent !== parent) {
        throw archiveParentChanged(session);
      }
      infoCurrent.assertCurrent();
      if (!above) {
        throw new Error(`session ${session} cannot be archived or restored`);
      }
      return { above, parent: currentParent };
    },
  );
  // Archiving changes info, so the fresh current watch closes before this mutation.
  return moveArchive(target.parent, session, true, ctx, target.above);
}

async function restore(request: Request, ctx: Root) {
  const session = text(request, "session") as WorkspaceId;
  const things = await ctx.get(Things, {});
  const pi = await things.pi({}, ctx);
  const archived = async () =>
    (await things.archivedOf({ workspaces: [session] }, ctx))[0]?.archived;
  if ((await archived()) !== true) {
    throw new Error(`session ${session} is not archived`);
  }
  await enabledRoot(session, ctx);
  // Pi Roam tells server code no archived session's place, and refuses a restore through another
  // one.
  for (const parent of [...(await projects(ctx)).map(({ workspace }) => workspace), pi]) {
    // eslint-disable-next-line no-await-in-loop -- Try restore parents in order, stopping at the first success.
    await moveArchive(parent, session, false, ctx).catch(() => undefined);
    // eslint-disable-next-line no-await-in-loop -- Check this parent attempt before trying the next one.
    if ((await archived()) === false) {
      // eslint-disable-next-line no-await-in-loop -- Verify the restored agent before returning.
      const { agent } = await liveEnabledRoot(
        session,
        ctx,
        async ({ agent, current }) => {
          current.assertCurrent();
          requireLiveAgent(agent, session);
          return { agent };
        },
        { recoverUseErrors: true },
      );
      try {
        requireLiveAgent(agent, session);
      } catch (error) {
        throw recoveryError(session, "is not live and enabled", error);
      }
      return {};
    }
  }
  throw new Error(`session ${session} has no live project; restore its project in Pi Roam`);
}

const OPERATIONS = new Map<unknown, Operation>([
  ["archive", archive],
  ["create", create],
  ["defaults", defaults],
  ["enable", enable],
  ["list", list],
  ["move", move],
  ["name", rename],
  ["restore", restore],
]);

/**
 * Run one real operation through HOST with a 60-second deadline and optional caller cancellation.
 * This is the internal behavioural-test seam; it does not add a socket request or reply field.
 * Abortion settles the waiter and reaches cooperative host calls, but cannot stop arbitrary work.
 */
export async function runSocketOperation(
  request: Record<string, unknown>,
  host: SocketOperationHost,
  context: Context,
  signal?: AbortSignal,
): Promise<object> {
  const operation = OPERATIONS.get(request.op);
  if (!operation) {
    throw new Error(`unknown op ${String(request.op)}`);
  }
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) {
    abort();
  } else {
    signal?.addEventListener("abort", abort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(new Error(`socket operation timed out after ${REQUEST_MS} ms`));
  }, REQUEST_MS);
  const scoped = withAbortSignal(controller.signal, context);
  try {
    scoped.abortSignal?.throwIfAborted();
    return await awaitWithContext(
      host.root((server) => operation(request, server, { context: scoped, host }), scoped),
      scoped,
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

/** Answer the one request of CONNECTION with ANSWER. */
export function converse(connection: Socket, answer: (line: string) => Promise<object>): void {
  let input = "";
  let answered = false;
  connection.setEncoding("utf8");
  connection.setTimeout(REQUEST_MS, () => connection.destroy());
  connection.on("error", () => connection.destroy());
  connection.on("data", (chunk: string) => {
    input += chunk;
    const end = input.indexOf("\n");
    if (answered || (end < 0 && input.length <= MAX_REQUEST)) {
      return;
    }
    answered = true;
    // One request per connection: what follows its line is not read.
    connection.removeAllListeners("data");
    connection.pause();
    (end < 0 || end > MAX_REQUEST
      ? Promise.reject(new Error("the request is too long"))
      : answer(input.slice(0, end))
    )
      .catch((error: unknown) => ({
        error: errorDetail(error),
        ok: false,
      }))
      .then((reply) => {
        if (!connection.destroyed) {
          connection.end(`${JSON.stringify(reply)}\n`);
        }
      })
      .catch(() => connection.destroy());
  });
}

/** Serve the socket, for every workspace, while the server is live. */
export function serveSocket(host: SocketFacetHost): void {
  contribute(host, coordinationKitPlugin.id("socket"), (self) => {
    // ServerRuntime is facet-lifetime runtime state, not mutable session row data. Its dataDir and
    // host are used for this socket's lifetime.
    const runtime = self.registry(ServerRuntime);
    self.onLive(async (ctx: Context) => {
      const path = join(runtime.value.dataDir, "coordination-kit.sock");
      // One `create` or `enable` at a time, so creation and its completion cannot overtake each
      // other.
      let writing: Promise<unknown> = Promise.resolve();
      const run = async (line: string, signal: AbortSignal): Promise<object> => {
        const request = JSON.parse(line) as Request;
        const answer = () => runSocketOperation(request, runtime.value.host, ctx, signal);
        const waiting = withAbortSignal(signal, ctx);
        let result: object;
        if (request.op === "create" || request.op === "enable") {
          const turn = writing.then(answer, answer);
          writing = turn.catch(() => undefined);
          result = await awaitWithContext(turn, waiting);
        } else {
          result = await awaitWithContext(answer(), waiting);
        }
        return { ok: true, ...result };
      };
      const connections = new Set<Socket>();
      const server = createServer((connection) => {
        const controller = new AbortController();
        connections.add(connection);
        connection.on("close", () => {
          controller.abort(new Error("socket connection closed"));
          connections.delete(connection);
        });
        converse(connection, (line) => run(line, controller.signal));
      });
      // A reload's new socket can be in place before this one closes, so only this socket's own
      // file, the same inode, is removed.
      let own: { readonly dev: number; readonly ino: number } | undefined;
      try {
        // Listen on a temporary name and move it into place, so the path always has a socket.
        const temporary = `${path}.${randomBytes(6).toString("hex")}`;
        await new Promise<void>((done, fail) => {
          server.once("error", fail);
          server.listen(temporary, done);
        });
        await chmod(temporary, 0o600);
        own = await lstat(temporary);
        await renameFile(temporary, path);
        await untilAborted(ctx);
      } finally {
        server.close();
        for (const connection of connections) {
          connection.destroy();
        }
        try {
          const now = lstatSync(path);
          if (own !== undefined && now.ino === own.ino && now.dev === own.dev) {
            unlinkSync(path);
          }
        } catch {
          // Socket cleanup is best-effort during shutdown.
        }
      }
    });
  });
}
