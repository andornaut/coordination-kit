// The work verbs as the CLI runs them: resolve the repository from --root and the registry, read
// the work file from local `main` and attribute the write to its registered owner.
import { realpathSync } from "node:fs";
import { performance } from "node:perf_hooks";

import { type CodexSpawn, readCodexSpawn } from "../adapters/codex/lineage.ts";
import { connectControl, type RpcClient } from "../adapters/codex/rpc.ts";
import { resolveCodexControlSocket } from "../adapters/shared/endpoints.ts";
import { type Layout, loadLayout } from "../core/configuration/layout.ts";
import { StateRootError } from "../core/configuration/stateRoot.ts";
import { type GitRunner, repositoryRoot } from "../core/git.ts";
import { isCanonicalUuid } from "../core/ids.ts";
import {
  resolveConversation,
  resolveHarness,
  resolveRole,
  UnknownRole,
} from "../registry/resolve.ts";
import type { Registry } from "../registry/schema.ts";
import { readRegistry } from "../registry/store.ts";
import { repositories, type Repository, workShipmentVerified } from "../status/collect.ts";
import { type StoreGeneration, withStore as withStoreService } from "../store/context.ts";
import { MEMORY, READ_ONLY_CLOCK, Store, type StoreContext } from "../store/db.ts";
import { dependentQuestions } from "../store/decisions/codexQuestions.ts";
import { displayPolicyHold } from "../store/decisions/policyHolds.ts";
import {
  type CoveringHold,
  type HoldCover,
  type HoldLookup,
  listDecisions,
  storeHolds,
} from "../store/decisions/questions.ts";
import { wakeOwner } from "../store/decisions/questionService.ts";
import { fileWorkerCaller } from "../store/files/workerAccess.ts";
import { verifiedSpawnCaller } from "../store/files/workerProof.ts";
import type { WakePorts } from "../store/messages/wake.ts";
import { sendWorkAction, type WorkAction } from "../store/messages/workActions.ts";
import {
  type CallerOptions,
  NATIVE_ID_VARIABLES,
  resolveCaller,
  resolveOperator,
} from "../store/sessions/identity.ts";
import { type Actor, ReasonedStoreError, StoreError, type WorkRef } from "../store/types.ts";
import {
  blockWork,
  checkRef,
  displayWork,
  FINISH_STATUSES,
  finishRepositoryWork,
  type FinishStatus,
  finishWork,
  readRepositoryWork,
  readWorkRecord,
  readyWork,
  recordEvidence,
  startWork,
  unblockWork,
  workHistory,
  type WorkHistoryEntry,
  type WorkRecord,
  type WorkStage,
  type WorkWrite,
} from "../store/work-records/work.ts";
import { parseDecisions } from "../workfiles/decisions.ts";
import {
  CONVENTION_FILE,
  fieldIds,
  type FrontMatterValue,
  parseFrontMatter,
  readWorkFiles,
} from "../workfiles/files.ts";
import { workOwner } from "../workfiles/owner.ts";
import { aiReviewOverride, requireAiReview } from "./aiReview.ts";

export interface Coordinator {
  readonly layout: Layout;
  readonly registry: Registry;
  readonly repositories: readonly Repository[];
}

export interface LiveContext extends StoreContext {
  readonly git: GitRunner;
  /** A command-owned generation. The dispatcher retains it through fenced output. */
  readonly generation?: StoreGeneration;
  /** The coordinator root, kept separate from the repository worktree. */
  readonly coordinatorRoot: string | undefined;
  /** The open holds covering an item; defaults to the store's hold records. */
  readonly holds?: HoldLookup;
  /** The Codex app-server's spawn record for the caller's own thread, read by `withCodexSpawn`. */
  readonly codexSpawn?: CodexSpawn | null;
  readonly wakePorts?: WakePorts;
}

const SPAWN_MS = 5000;

/**
 * Read the caller's own Codex spawn record before a verb that admits a verified worker. Only an
 * environment `CODEX_THREAD_ID` that binds no role, without `--native-id`, is read. An
 * unavailable control socket or registry leaves the caller unproved.
 */
export async function withCodexSpawn(
  context: LiveContext,
  options: CallerOptions,
): Promise<LiveContext> {
  if (options.worker === undefined || context.generation) {
    return context;
  }
  const child = context.env[NATIVE_ID_VARIABLES.codex];
  const root = context.coordinatorRoot;
  if (options.nativeId !== undefined || !isCanonicalUuid(child) || root === undefined) {
    return context;
  }
  try {
    const registry = readRegistry(loadLayout(root));
    if (Object.keys(registry.roles).some((role) => resolveConversation(registry, role) === child)) {
      return context;
    }
  } catch {
    return context;
  }
  const deadline = performance.now() + SPAWN_MS;
  let client: RpcClient;
  try {
    client = await connectControl(deadline, resolveCodexControlSocket({ env: context.env }).path);
  } catch {
    return { ...context, codexSpawn: null };
  }
  try {
    return { ...context, codexSpawn: await readCodexSpawn(client, child, deadline) };
  } catch {
    return { ...context, codexSpawn: null };
  } finally {
    client.close();
  }
}

export function openCoordinator(git: GitRunner, root: string | undefined): Coordinator {
  if (root === undefined) {
    throw new StoreError("coordinator-unset");
  }
  let layout: Layout;
  let registry: Registry;
  try {
    layout = loadLayout(root);
    registry = readRegistry(layout);
  } catch {
    throw new StoreError("registry-unavailable");
  }
  return { layout, registry, repositories: repositories({ git }, layout, registry) };
}

function liveCoordinator(context: LiveContext): Coordinator {
  const { coordinatorRoot, generation, git } = context;
  if (generation === undefined) {
    return openCoordinator(git, coordinatorRoot);
  }
  const { layout } = generation;
  if (coordinatorRoot !== layout.root) {
    throw new StoreError("cutover-root");
  }
  const registry = generation.readRegistry();
  return { layout, registry, repositories: repositories({ git }, layout, registry) };
}

/** The registered repository that holds `worktree`. */
export function repositoryAt(
  git: GitRunner,
  coordinator: Coordinator,
  worktree: string,
): Repository {
  let path: string;
  try {
    path = realpathSync(repositoryRoot(git, worktree));
  } catch {
    throw new StoreError("repository-unavailable");
  }
  const found = coordinator.repositories.find((repository) => repository.path === path);
  if (found === undefined || found.reason !== null) {
    throw new StoreError("repository-unregistered");
  }
  return found;
}

function repositoryNamed(coordinator: Coordinator, name: string): Repository {
  const found =
    coordinator.repositories.find((repository) => repository.name === name) ??
    coordinator.repositories.find((repository) => repository.previousName === name);
  if (found === undefined) {
    throw new StoreError("repository-unregistered");
  }
  return found;
}

interface MainWorkFile {
  readonly path: string;
  readonly fields: Readonly<Record<string, FrontMatterValue>>;
  readonly text: string;
  readonly status: string | null;
  readonly title: string | null;
}

/** `docs/work/<id>.md` as committed on the repository's local `main`, or null when absent. */
export function readMainWorkFile(
  git: GitRunner,
  repository: Repository,
  id: string,
): MainWorkFile | null {
  const path = `docs/work/${id}.md`;
  let text: string;
  try {
    text = git(repository.path, ["show", `refs/heads/main:${path}`]);
  } catch {
    return null;
  }
  const parsed = parseFrontMatter(text);
  if (parsed === null || parsed.problems.length > 0) {
    return null;
  }
  const { fields } = parsed;
  const value = (key: string) => (typeof fields[key] === "string" ? fields[key] : null);
  if (value("id") !== id) {
    return null;
  }
  return { fields, path, status: value("status"), text, title: value("title") };
}

/** Explicit owners may use an exact role key, scoped to this repository. */
export function canonicalOwner(repository: Repository, { fields }: MainWorkFile): string | null {
  const { owner } = fields;
  if (owner === undefined) {
    return workOwner(repository, fields);
  }
  return typeof owner === "string" && repository.roles.includes(owner) ? owner : null;
}

/** The canonical owner of an approved work item at the time of a message transfer. */
export function approvedWorkTransferTarget(
  store: Store,
  git: GitRunner,
  layout: Layout,
  registry: Registry,
  ref: WorkRef,
): { owner: string; ref: WorkRef } {
  const matches = repositories({ git }, layout, registry).filter(
    ({ name, previousName }) => name === ref.repository || previousName === ref.repository,
  );
  const repository = matches.length === 1 ? matches[0] : undefined;
  if (repository === undefined || repository.reason !== null) {
    throw new StoreError("repository-unregistered");
  }
  const file = readMainWorkFile(git, repository, ref.id);
  if (file?.status !== "approved") {
    throw new StoreError("message-transfer-target-not-live");
  }
  const owner = canonicalOwner(repository, file);
  if (owner === null) {
    throw new StoreError("owner-unresolved");
  }
  return { owner, ref: storedWorkRef(store, repository, ref.id) };
}

/**
 * The work files on the repository's local `main` whose `supersedes` (one ID or a list) names
 * `id`, in ID order. One `git grep` for the ID narrows the candidates, which are then parsed. The
 * item's own file always matches, so a failing grep is a repository error.
 */
function mainSuccessors(git: GitRunner, repository: Repository, id: string): string[] {
  const prefix = "refs/heads/main:";
  let listing: string;
  try {
    listing = git(repository.path, [
      "grep",
      "-z",
      "-l",
      "-F",
      "-e",
      id,
      "refs/heads/main",
      "--",
      "docs/work/",
    ]);
  } catch {
    throw new StoreError("repository-unavailable");
  }
  const stems = listing
    .split("\0")
    .filter((name) => name.startsWith(prefix))
    .map((name) => name.slice(prefix.length))
    .filter(
      (path) => /^docs\/work\/[^/]+\.md$/.test(path) && path !== `docs/work/${CONVENTION_FILE}`,
    )
    .map((path) => path.slice("docs/work/".length, -".md".length))
    .filter((stem) => stem !== id);
  return stems
    .filter((stem) => {
      const file = readMainWorkFile(git, repository, stem);
      return file !== null && fieldIds(file.fields.supersedes).includes(id);
    })
    .sort();
}

interface Target {
  readonly coordinator: Coordinator;
  readonly repository: Repository;
  readonly file: MainWorkFile;
  readonly ref: WorkRef;
  readonly owner: string;
}

function equivalentWorkRefs(repository: Repository, id: string): WorkRef[] {
  return [
    { id, repository: repository.name },
    ...(repository.previousName ? [{ id, repository: repository.previousName }] : []),
  ];
}

function storedWorkRef(store: Store, repository: Repository, id: string): WorkRef {
  const refs = equivalentWorkRefs(repository, id);
  const existing = refs.filter((ref) => store.index.get("work", [ref.repository, ref.id]));
  if (existing.length > 1) {
    throw new StoreError("work-repository-conflict");
  }
  return existing[0] ?? refs[0]!;
}

function workHolds(context: LiveContext, store: Store, at: Target): readonly CoveringHold[] {
  const holds = equivalentWorkRefs(at.repository, at.ref.id).flatMap((ref) =>
    (context.holds ?? storeHolds)(store, ref, holdCover(at)),
  );
  return [...new Map(holds.map((hold) => [hold.id, hold])).values()];
}

/** A hold covers an item through its owner role, and through its app for an app repository. */
function holdCover(at: Target): HoldCover {
  return { appId: at.repository.kind === "game" ? at.repository.name : null, owner: at.owner };
}

function target(context: LiveContext, worktree: string, id: string): Target {
  const coordinator = liveCoordinator(context);
  const repository = repositoryAt(context.git, coordinator, worktree);
  const ref = checkRef({ id, repository: repository.name });
  const file = readMainWorkFile(context.git, repository, id);
  if (file === null) {
    throw new StoreError("work-file-missing");
  }
  const owner = canonicalOwner(repository, file);
  if (owner === null) {
    throw new StoreError("owner-unresolved");
  }
  return { coordinator, file, owner, ref, repository };
}

/** Ambient identity is optional. Explicit claims and paired receipts require an exact match. */
function ownerActor(
  context: LiveContext,
  at: Target,
  options: CallerOptions,
  mode: "start" | "started" | "paired" | "none" = "none",
): Actor {
  const { layout, registry } = at.coordinator;
  if (options.worker === undefined && options.nativeId === undefined && mode !== "paired") {
    const actor = resolveOperator(registry, context.env);
    return actor.role === at.owner ? actor : { nativeId: null, role: at.owner };
  }
  const workerProof =
    (mode !== "start" && mode !== "started") || context.generation !== undefined
      ? undefined
      : fileWorkerCaller(
          context,
          layout,
          (store, nativeId) =>
            mode === "start" ||
            store
              .events({ kinds: ["work.started"] })
              .some(
                ({ actor, payload }) =>
                  actor.nativeId === nativeId &&
                  equivalentWorkRefs(at.repository, at.ref.id).some(
                    ({ repository }) => payload.repository === repository,
                  ) &&
                  payload.id === at.ref.id,
              ),
          (nativeId) => verifiedSpawnCaller(registry, context.codexSpawn, nativeId),
        );
  const actor = resolveCaller(registry, context.env, options, workerProof);
  if (actor.role !== at.owner) {
    throw new StoreError("not-owner");
  }
  return actor;
}

function withWorkWrite<T>(
  context: LiveContext,
  target: Target,
  write: (store: Store, at: Target) => T,
): T {
  return withStore(context, target.coordinator.layout, (store) =>
    store.transaction(() =>
      write(store, {
        ...target,
        ref: storedWorkRef(store, target.repository, target.ref.id),
      }),
    ),
  );
}

function withStore<T>(
  context: LiveContext,
  layout: Layout,
  body: (store: Store) => T,
  createMissing = true,
): T {
  const { generation } = context;
  if (generation) {
    if (generation.layout !== layout) {
      throw new StoreError("cutover-root");
    }
    if (createMissing && !generation.writable) {
      throw new StoreError("cutover-command-unsupported");
    }
    generation.assertSnapshot();
    const result = body(generation.store);
    generation.assertSnapshot();
    return result;
  }
  let store: Store;
  try {
    store = createMissing
      ? Store.forLayout(context, layout)
      : (Store.readLayout(context, layout) ?? Store.open(READ_ONLY_CLOCK, MEMORY));
  } catch (error) {
    if (error instanceof StateRootError) {
      throw new StoreError("store-unavailable");
    }
    throw error;
  }
  try {
    return body(store);
  } finally {
    store.close();
  }
}

interface WorkOutput {
  readonly schema: 1;
  readonly repository: string;
  readonly id: string;
  readonly owner: string;
  readonly workFile: { readonly path: string; readonly status: string | null };
  readonly duplicate: boolean;
  readonly record: WorkRecord;
  readonly notice?: { readonly id: string; readonly recipient: string };
}

function output(context: LiveContext, store: Store, at: Target, written: WorkWrite): WorkOutput {
  const [current, previous] = equivalentWorkRefs(at.repository, at.ref.id);
  const joined = previous === undefined ? null : readRepositoryWork(store, current!, previous);
  const record =
    joined === null ? written.record : { ...written.record, children: joined.children };
  const publicName = workRoleDisplay(context, at);
  return {
    duplicate: written.duplicate,
    id: at.ref.id,
    owner: publicName(at.owner),
    record: displayWork(record, publicName),
    repository: at.repository.name,
    schema: 1,
    workFile: { path: at.file.path, status: at.file.status },
  };
}

function workActionNotice(
  context: LiveContext,
  store: Store,
  at: Target,
  actor: Actor,
  written: WorkWrite,
  action: WorkAction,
  recipient: string | null,
): WorkOutput {
  const result = output(context, store, at, written);
  if (
    written.duplicate ||
    recipient === null ||
    (recipient === actor.role && actor.worker === undefined) ||
    !Object.hasOwn(at.coordinator.registry.roles, recipient)
  ) {
    return result;
  }
  // The transition and its original commit together. A replay can never generate a second notice.
  const message = sendWorkAction(store, actor, at.ref, action, recipient);
  return { ...result, notice: { id: message, recipient: workRoleDisplay(context, at)(recipient) } };
}

/** The transition and its notice are durable before the existing transport attempts a wake. */
export async function wakeWorkNotice(
  context: LiveContext,
  result: WorkOutput,
): Promise<WorkOutput> {
  const { notice } = result;
  if (notice === undefined || context.coordinatorRoot === undefined) {
    return result;
  }
  const { generation } = context;
  const service = {
    ...(generation === undefined ? {} : { generation }),
    clock: context.clock,
    env: context.env,
    layout: generation?.layout ?? loadLayout(context.coordinatorRoot),
    ...(context.wakePorts === undefined ? {} : { ports: context.wakePorts }),
  };
  const storedRecipient = generation?.identity.storedRole(notice.recipient) ?? notice.recipient;
  await withStoreService(service, (store) => wakeOwner(service, store, storedRecipient));
  return result;
}

function requireStatus(at: Target, statuses: readonly string[], code: string): void {
  if (!statuses.includes(at.file.status ?? "")) {
    throw new StoreError(code);
  }
}

/** `<repository>:<id>`. */
export function parseWorkRef(value: string): WorkRef {
  const at = value.lastIndexOf(":");
  if (at <= 0) {
    throw new StoreError("invalid-parent");
  }
  return checkRef({ id: value.slice(at + 1), repository: value.slice(0, at) });
}

function pendingWorkQuestions(store: Store, at: Target): string[] {
  return [
    ...new Set(
      equivalentWorkRefs(at.repository, at.ref.id).flatMap((ref) => dependentQuestions(store, ref)),
    ),
  ];
}

function requireAnsweredDependencies(store: Store, at: Target): void {
  if (pendingWorkQuestions(store, at).length > 0) {
    throw new StoreError("work-question-pending");
  }
}

export function workStart(
  context: LiveContext,
  options: CallerOptions,
  input: {
    readonly worktree: string;
    readonly id: string;
    readonly parent?: string;
    readonly dispatch?: string;
  },
): WorkOutput {
  const at = target(context, input.worktree, input.id);
  const actor = ownerActor(context, at, options, input.parent === undefined ? "none" : "start");
  requireStatus(at, ["approved"], "work-not-approved");
  let parent: { id: string; repository: Repository } | null = null;
  if (input.parent !== undefined) {
    const ref = parseWorkRef(input.parent);
    const repository = repositoryNamed(at.coordinator, ref.repository);
    if (readMainWorkFile(context.git, repository, ref.id) === null) {
      throw new StoreError("parent-missing");
    }
    parent = { id: ref.id, repository };
  }
  return withWorkWrite(context, at, (store, at) => {
    const holds = workHolds(context, store, at);
    if (holds.length > 0) {
      throw new StoreError("work-held");
    }
    requireAnsweredDependencies(store, at);
    const prior = parent === null ? null : (readWorkRecord(store, at.ref)?.parent ?? null);
    const parentRef =
      parent === null
        ? null
        : prior?.id === parent.id &&
            equivalentWorkRefs(parent.repository, parent.id).some(
              ({ repository }) => repository === prior.repository,
            )
          ? prior
          : storedWorkRef(store, parent.repository, parent.id);
    return output(
      context,
      store,
      at,
      startWork(store, actor, {
        owner: at.owner,
        parent: parentRef,
        ref: at.ref,
        ...(input.dispatch === undefined ? {} : { dispatch: input.dispatch }),
      }),
    );
  });
}

export function workEvidence(
  context: LiveContext,
  options: CallerOptions,
  input: {
    readonly worktree: string;
    readonly id: string;
    readonly stage: WorkStage;
    readonly sha: string;
    readonly ref?: string;
  },
): WorkOutput {
  const at = target(context, input.worktree, input.id);
  const actor = ownerActor(
    context,
    at,
    options,
    input.stage === "implemented" ? "started" : "none",
  );
  requireStatus(at, ["approved", "done"], "work-not-approved");
  return withWorkWrite(context, at, (store, at) =>
    output(
      context,
      store,
      at,
      recordEvidence(store, actor, {
        evidenceRef: input.ref ?? null,
        ref: at.ref,
        sha: input.sha.toLowerCase(),
        stage: input.stage,
      }),
    ),
  );
}

export function workBlock(
  context: LiveContext,
  options: CallerOptions,
  input: {
    readonly worktree: string;
    readonly id: string;
    readonly reason: string;
    readonly owner?: string;
  },
): WorkOutput {
  const at = target(context, input.worktree, input.id);
  const actor = ownerActor(context, at, options);
  let owner = null;
  if (input.owner !== undefined) {
    try {
      owner =
        context.generation?.identity.storedRole(input.owner) ??
        resolveRole(at.coordinator.registry, input.owner);
    } catch (error) {
      if (context.generation === undefined && error instanceof UnknownRole) {
        throw new StoreError("owner-unregistered");
      }
      throw error;
    }
  }
  return withWorkWrite(context, at, (store, at) => {
    const written = blockWork(store, actor, { owner, reason: input.reason, ref: at.ref });
    return workActionNotice(context, store, at, actor, written, "blocked", owner);
  });
}

export function workUnblock(
  context: LiveContext,
  options: CallerOptions,
  input: { readonly worktree: string; readonly id: string },
): WorkOutput {
  const at = target(context, input.worktree, input.id);
  const actor = ownerActor(context, at, options);
  return withWorkWrite(context, at, (store, at) =>
    output(context, store, at, unblockWork(store, actor, { ref: at.ref })),
  );
}

export function workReviewSettings(context: LiveContext, worktree: string, id: string) {
  const at = target(context, worktree, id);
  const override = aiReviewOverride(at.file.fields["ai-review"]);
  return {
    effectiveHarness: () => resolveHarness(at.coordinator.registry, at.owner),
    ...(override === undefined ? {} : { override }),
  };
}

export function workReady(
  context: LiveContext,
  options: CallerOptions,
  input: { readonly worktree: string; readonly id: string },
): WorkOutput {
  const at = target(context, input.worktree, input.id);
  const actor = ownerActor(context, at, options, "started");
  return withWorkWrite(context, at, (store, at) => {
    requireAnsweredDependencies(store, at);
    const override = aiReviewOverride(at.file.fields["ai-review"]);
    requireAiReview({
      effectiveHarness: () => resolveHarness(at.coordinator.registry, at.owner),
      ...(override === undefined ? {} : { override }),
      env: context.env,
      explicitCaller: options.nativeId !== undefined,
      git: context.git,
      id: at.ref.id,
      reviewCommand: `coordination-kit work review ${at.ref.id}`,
      root: input.worktree,
    });
    const written = readyWork(store, actor, { ref: at.ref });
    const parent = written.record.parent;
    if (written.duplicate || parent === null) {
      return output(context, store, at, written);
    }
    const repository = at.coordinator.repositories.find(
      (item) => item.name === parent.repository || item.previousName === parent.repository,
    );
    const file =
      repository === undefined || repository.reason !== null
        ? null
        : readMainWorkFile(context.git, repository, parent.id);
    const owner =
      repository !== undefined &&
      file?.status === "approved" &&
      readWorkRecord(store, storedWorkRef(store, repository, parent.id))?.finishedAt == null
        ? canonicalOwner(repository, file)
        : null;
    return workActionNotice(context, store, at, actor, written, "ready", owner);
  });
}

export function workFinish(
  context: LiveContext,
  options: CallerOptions,
  input: { readonly worktree: string; readonly id: string; readonly previousRepository?: string },
): WorkOutput {
  const at = target(context, input.worktree, input.id);
  if (input.previousRepository !== undefined) {
    const actor = ownerActor(context, at, options, "paired");
    requireStatus(at, ["done"], "work-not-done");
    const [current, previous] = equivalentWorkRefs(at.repository, at.ref.id);
    if (at.repository.kind !== "coordinator" || previous?.repository !== input.previousRepository) {
      throw new StoreError("work-repository-conflict");
    }
    return withStore(context, at.coordinator.layout, (store) =>
      store.transaction(() => {
        if (workHolds(context, store, at).length > 0) {
          throw new StoreError("work-held");
        }
        requireAnsweredDependencies(store, at);
        return output(
          context,
          store,
          at,
          finishRepositoryWork(store, actor, current!, previous, at.owner),
        );
      }),
    );
  }
  const actor = ownerActor(context, at, options);
  requireStatus(at, ["approved", ...FINISH_STATUSES], "work-not-done");
  const status = at.file.status === "approved" ? "done" : (at.file.status as FinishStatus);
  const successors =
    status === "superseded" ? mainSuccessors(context.git, at.repository, at.ref.id) : [];
  if (status === "superseded" && successors.length === 0) {
    throw new StoreError("successor-missing");
  }
  return withWorkWrite(context, at, (store, at) => {
    requireAnsweredDependencies(store, at);
    if (
      status === "done" &&
      (at.repository.kind === "game" ||
        at.repository.kind === "kit" ||
        at.file.fields.shipment !== undefined) &&
      readWorkRecord(store, at.ref)?.finishedAt == null &&
      !workShipmentVerified(context.git, at.coordinator.layout, at.repository, store, at.ref.id)
    ) {
      throw new ReasonedStoreError(
        "work-shipment-unverified",
        "Record the merged revision and matching shipment evidence with work evidence, then retry.",
      );
    }
    return output(
      context,
      store,
      at,
      finishWork(store, actor, { owner: at.owner, ref: at.ref, status, successors }),
    );
  });
}

interface ShowOutput {
  readonly schema: 1;
  readonly repository: string;
  readonly id: string;
  readonly owner: string;
  readonly workFile: {
    readonly path: string;
    readonly status: string | null;
    readonly title: string | null;
  };
  /** Null when the store has no record of the item. */
  readonly record: WorkRecord | null;
  readonly children?: WorkRecord["children"];
  readonly holds: readonly CoveringHold[];
  readonly pendingQuestions?: readonly string[];
}

function workRoleDisplay(context: LiveContext, at: Target) {
  const { generation } = context;
  const { registry } = at.coordinator;
  return (role: string): string =>
    generation && Object.hasOwn(registry.roles, role) ? generation.identity.publicName(role) : role;
}

function displayWorkHold(hold: CoveringHold, publicName: (role: string) => string): CoveringHold {
  return {
    ...hold,
    owner: hold.owner === null ? null : publicName(hold.owner),
    ...(hold.policy === undefined ? {} : { policy: displayPolicyHold(hold.policy, publicName) }),
  };
}

function displayWorkEvent(event: WorkHistoryEntry, publicName: (role: string) => string) {
  const key = event.kind === "work.blocked" ? "blockOwner" : "owner";
  const owner = event.payload[key];
  return {
    ...event,
    actor: event.actor === null ? null : publicName(event.actor),
    payload:
      typeof owner === "string" ? { ...event.payload, [key]: publicName(owner) } : event.payload,
  };
}

export function workShow(
  context: LiveContext,
  input: { readonly worktree: string; readonly id: string },
): ShowOutput {
  const at = target(context, input.worktree, input.id);
  return withStore(
    context,
    at.coordinator.layout,
    (store) => {
      const pendingQuestions = pendingWorkQuestions(store, at);
      const holds = workHolds(context, store, at);
      const previous = equivalentWorkRefs(at.repository, at.ref.id)[1];
      const view = previous ? readRepositoryWork(store, at.ref, previous) : undefined;
      const record = view === undefined ? readWorkRecord(store, at.ref) : view.record;
      const children = view?.children ?? [];
      const publicName = workRoleDisplay(context, at);
      return {
        ...(record === null && children.length > 0 ? { children } : {}),
        holds: holds.map((hold) => displayWorkHold(hold, publicName)),
        id: at.ref.id,
        owner: publicName(at.owner),
        ...(pendingQuestions.length === 0 ? {} : { pendingQuestions }),
        record: record ? displayWork(record, publicName) : record,
        repository: at.ref.repository,
        schema: 1 as const,
        workFile: { path: at.file.path, status: at.file.status, title: at.file.title },
      };
    },
    false,
  );
}

export function workHistoryOf(
  context: LiveContext,
  input: { readonly worktree: string; readonly id: string },
): {
  readonly schema: 1;
  readonly repository: string;
  readonly id: string;
  readonly events: readonly WorkHistoryEntry[];
} {
  const at = target(context, input.worktree, input.id);
  return withStore(
    context,
    at.coordinator.layout,
    (store) => {
      const events = equivalentWorkRefs(at.repository, at.ref.id)
        .flatMap((ref) => workHistory(store, ref))
        .sort((a, b) => a.seq - b.seq);
      const publicName = workRoleDisplay(context, at);
      return {
        events: events.map((event) => displayWorkEvent(event, publicName)),
        id: at.ref.id,
        repository: at.ref.repository,
        schema: 1 as const,
      };
    },
    false,
  );
}

/** A decision record as `graph` and `work check --decisions` read it. */
interface StoreDecision {
  readonly id: string;
  readonly work: string;
  readonly repository: string | null;
  readonly question: string | null;
  readonly by: string | null;
  readonly at: string | null;
  readonly role: string | null;
  readonly supersedes: string | null;
  readonly text: string | null;
}

/**
 * The store's decision records through `listDecisions`. A decision ID here is `D<n>`; the record's
 * `<work>/D<n>` and `supersedes` keep their full form. Decisions record no repository: work IDs
 * carry their repository's prefix.
 */
export function storeDecisions(store: Pick<Store, "index">): StoreDecision[] {
  return listDecisions(store).map((decision) => ({
    at: decision.at,
    by: decision.by,
    id: decision.id.slice(decision.id.lastIndexOf("/") + 1),
    question: decision.question,
    repository: null,
    role: decision.role,
    supersedes: decision.supersedes,
    text: decision.text,
    work: decision.work,
  }));
}

/**
 * `work check --decisions`: store decisions of this repository's items that the work file in the
 * checked worktree does not record. Each is `{path, decision}`.
 */
export function unrecordedDecisions(
  context: LiveContext,
  worktree: string,
): { readonly path: string; readonly decision: string }[] {
  const coordinator = liveCoordinator(context);
  const repository = repositoryAt(context.git, coordinator, worktree);
  const files = new Map(
    readWorkFiles(worktree).map((file) => [
      file.stem,
      { ids: new Set(parseDecisions(file.text).decisions.map((d) => d.id)), path: file.path },
    ]),
  );
  return withStore(
    context,
    coordinator.layout,
    (store) =>
      storeDecisions(store).flatMap((decision) => {
        if (decision.repository !== null && decision.repository !== repository.name) {
          return [];
        }
        const file = files.get(decision.work);
        if (file === undefined) {
          return decision.repository === repository.name
            ? [
                {
                  decision: `${decision.work}/${decision.id}`,
                  path: `docs/work/${decision.work}.md`,
                },
              ]
            : [];
        }
        return file.ids.has(decision.id)
          ? []
          : [{ decision: `${decision.work}/${decision.id}`, path: file.path }];
      }),
    false,
  );
}
