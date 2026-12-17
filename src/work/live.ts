// Work-file items: the work file on the app's local `main` names the owner and status, and the
// store records live progress. Each write is the caller's: the calling session's role, which must
// be the item's owner, or from a plain shell the operator.
import { realpathSync } from "node:fs";

import type { Layout } from "../core/configuration/layout.ts";
import { StateRootError } from "../core/configuration/stateRoot.ts";
import { type GitRunner, repositoryRoot } from "../core/git.ts";
import { resolveHarness } from "../registry/resolve.ts";
import type { Registry } from "../registry/schema.ts";
import { readRegistry } from "../registry/store.ts";
import { workShipmentVerified } from "../status/collect.ts";
import { withStore as withStoreService } from "../store/context.ts";
import { MEMORY, READ_ONLY_CLOCK, Store } from "../store/db.ts";
import { dependentQuestions } from "../store/decisions/codexQuestions.ts";
import {
  type CoveringHold,
  type HoldCover,
  listDecisions,
  storeHolds,
} from "../store/decisions/questions.ts";
import { wakeOwner } from "../store/decisions/questionService.ts";
import { sendWorkAction, type WorkAction } from "../store/messages/workActions.ts";
import { identifyCaller, isOperator } from "../store/sessions/identity.ts";
import { type Actor, ReasonedStoreError, StoreError, type WorkRef } from "../store/types.ts";
import {
  blockWork,
  checkRef,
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
import {
  CONVENTION_FILE,
  fieldIds,
  type FrontMatterValue,
  OPEN_STATUSES,
  parseFrontMatter,
} from "../workfiles/files.ts";
import { workOwner } from "../workfiles/owner.ts";
import { aiReviewOverride, requireAiReview } from "./aiReview.ts";
import {
  type App,
  appNamed,
  type ItemRef,
  listApps,
  parseItemRef,
  storeNames,
  workDirectory,
  workFilePath,
} from "./apps.ts";
import type { WorkContext } from "./context.ts";

interface MainWorkFile {
  readonly path: string;
  readonly fields: Readonly<Record<string, FrontMatterValue>>;
  readonly text: string;
  readonly status: string | null;
  readonly title: string | null;
}

/** `<app path>/docs/work/<id>.md` as committed on the checkout's local `main`, or null. */
export function readMainWorkFile(git: GitRunner, app: App, id: string): MainWorkFile | null {
  const path = workFilePath(app, id);
  if (app.checkout === null) {
    return null;
  }
  let text: string;
  try {
    text = git(app.checkout, ["show", `refs/heads/main:${path}`]);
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

/** The work file's owner: an exact role key of the app, else the app's resolved owner. */
export function canonicalOwner(app: App, { fields }: MainWorkFile): string | null {
  return workOwner(app, fields);
}

function isOpen(status: string | null | undefined): boolean {
  return (OPEN_STATUSES as readonly (string | null | undefined)[]).includes(status);
}

/** `APP:WORK_ID`, syntactically; `invalid-parent` otherwise. */
export function parseWorkRef(value: string): WorkRef {
  const at = value.lastIndexOf(":");
  if (at <= 0) {
    throw new StoreError("invalid-parent");
  }
  return checkRef({ id: value.slice(at + 1), repository: value.slice(0, at) });
}

/** The canonical owner of an open work item at the time of a message transfer. */
export function openWorkTransferTarget(
  store: Store,
  git: GitRunner,
  layout: Layout,
  _registry: Registry,
  ref: WorkRef,
): { owner: string; ref: WorkRef } {
  let app: App;
  try {
    app = appNamed(listApps(git, layout), ref.repository);
  } catch {
    throw new StoreError("app-unknown");
  }
  if (app.reason !== null) {
    throw new StoreError("app-unavailable");
  }
  const file = readMainWorkFile(git, app, ref.id);
  if (file === null || !isOpen(file.status)) {
    throw new StoreError("message-transfer-target-not-live");
  }
  const owner = canonicalOwner(app, file);
  if (owner === null) {
    throw new StoreError("owner-unresolved");
  }
  return { owner, ref: storedWorkRef(store, app, ref.id) };
}

/**
 * The work files on the app's local `main` whose `supersedes` (one ID or a list) names `id`, in ID
 * order. One `git grep` for the ID narrows the candidates, which are then parsed. The item's own
 * file always matches, so a failing grep is a checkout error.
 */
function mainSuccessors(git: GitRunner, app: App, id: string): string[] {
  const prefix = "refs/heads/main:";
  const directory = `${workDirectory(app)}/`;
  let listing: string;
  try {
    listing = git(app.checkout!, [
      "grep",
      "-z",
      "-l",
      "-F",
      "-e",
      id,
      "refs/heads/main",
      "--",
      directory,
    ]);
  } catch {
    throw new StoreError("app-unavailable");
  }
  const stems = listing
    .split("\0")
    .filter((name) => name.startsWith(prefix))
    .map((name) => name.slice(prefix.length))
    .filter((path) => path.startsWith(directory))
    .map((path) => path.slice(directory.length))
    .filter((name) => /^[^/]+\.md$/.test(name) && name !== CONVENTION_FILE)
    .map((name) => name.slice(0, -".md".length))
    .filter((stem) => stem !== id);
  return stems
    .filter((stem) => {
      const file = readMainWorkFile(git, app, stem);
      return file !== null && fieldIds(file.fields.supersedes).includes(id);
    })
    .sort();
}

interface Target {
  readonly registry: Registry;
  readonly app: App;
  readonly file: MainWorkFile;
  readonly ref: WorkRef;
  readonly owner: string;
}

function equivalentWorkRefs(app: App, id: string): WorkRef[] {
  return storeNames(app).map((repository) => ({ id, repository }));
}

function storedWorkRef(store: Store, app: App, id: string): WorkRef {
  const refs = equivalentWorkRefs(app, id);
  const existing = refs.filter((ref) => store.index.get("work", [ref.repository, ref.id]));
  if (existing.length > 1) {
    throw new StoreError("work-app-conflict");
  }
  return existing[0] ?? refs[0]!;
}

function workHolds(context: WorkContext, store: Store, at: Target): readonly CoveringHold[] {
  const holds = equivalentWorkRefs(at.app, at.ref.id).flatMap((ref) =>
    (context.holds ?? storeHolds)(store, ref, holdCover(at)),
  );
  return [...new Map(holds.map((hold) => [hold.id, hold])).values()];
}

/** A hold covers an item through its owner role and through its app. */
function holdCover(at: Target): HoldCover {
  return { appId: at.app.id, owner: at.owner };
}

function target(context: WorkContext, item: ItemRef): Target {
  let roles: Registry;
  try {
    roles = readRegistry(context.layout);
  } catch {
    throw new StoreError("registry-unavailable");
  }
  if (item.app.reason !== null) {
    throw new StoreError("app-unavailable");
  }
  const ref = checkRef({ id: item.id, repository: item.app.id });
  const file = readMainWorkFile(context.git, item.app, item.id);
  if (file === null) {
    throw new StoreError("work-file-missing");
  }
  const owner = canonicalOwner(item.app, file);
  if (owner === null) {
    throw new StoreError("owner-unresolved");
  }
  return { app: item.app, file, owner, ref, registry: roles };
}

/** The caller, who must be the item's owner unless the caller is the operator. */
function callerFor(context: WorkContext, at: Target): Actor {
  const caller = identifyCaller(at.registry, context.env);
  if (!isOperator(caller) && caller.role !== at.owner) {
    throw new StoreError("not-owner");
  }
  return caller;
}

function withWorkWrite<T>(
  context: WorkContext,
  target: Target,
  write: (store: Store, at: Target) => T,
): T {
  return withStore(context, (store) =>
    store.transaction(() =>
      write(store, { ...target, ref: storedWorkRef(store, target.app, target.ref.id) }),
    ),
  );
}

function withStore<T>(context: WorkContext, body: (store: Store) => T, createMissing = true): T {
  let store: Store;
  try {
    store = createMissing
      ? Store.forLayout(context, context.layout)
      : (Store.readLayout(context, context.layout) ?? Store.open(READ_ONLY_CLOCK, MEMORY));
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
  readonly app: string;
  readonly id: string;
  readonly owner: string;
  readonly workFile: { readonly path: string; readonly status: string | null };
  readonly duplicate: boolean;
  readonly record: WorkRecord;
  readonly notice?: { readonly id: string; readonly recipient: string };
}

function output(store: Store, at: Target, written: WorkWrite): WorkOutput {
  const [current, previous] = equivalentWorkRefs(at.app, at.ref.id);
  const joined = previous === undefined ? null : readRepositoryWork(store, current!, previous);
  const record =
    joined === null ? written.record : { ...written.record, children: joined.children };
  return {
    app: at.app.id,
    duplicate: written.duplicate,
    id: at.ref.id,
    owner: at.owner,
    record,
    schema: 1,
    workFile: { path: at.file.path, status: at.file.status },
  };
}

function workActionNotice(
  store: Store,
  at: Target,
  actor: Actor,
  written: WorkWrite,
  action: WorkAction,
  recipient: string | null,
): WorkOutput {
  const result = output(store, at, written);
  if (
    written.duplicate ||
    recipient === null ||
    recipient === actor.role ||
    !Object.hasOwn(at.registry.roles, recipient)
  ) {
    return result;
  }
  // The transition and its original commit together. A replay can never generate a second notice.
  const message = sendWorkAction(store, actor, at.ref, action, recipient);
  return { ...result, notice: { id: message, recipient } };
}

/** The transition and its notice are durable before the existing transport attempts a wake. */
export async function wakeWorkNotice(
  context: WorkContext,
  result: WorkOutput,
): Promise<WorkOutput> {
  const { notice } = result;
  if (notice === undefined) {
    return result;
  }
  const service = {
    clock: context.clock,
    env: context.env,
    layout: context.layout,
    ...(context.wakePorts === undefined ? {} : { ports: context.wakePorts }),
  };
  await withStoreService(service, (store) => wakeOwner(service, store, notice.recipient));
  return result;
}

function requireStatus(at: Target, statuses: readonly string[], code: string): void {
  if (!statuses.includes(at.file.status ?? "")) {
    throw new StoreError(code);
  }
}

function pendingWorkQuestions(store: Store, at: Target): string[] {
  return [
    ...new Set(
      equivalentWorkRefs(at.app, at.ref.id).flatMap((ref) => dependentQuestions(store, ref)),
    ),
  ];
}

function requireAnsweredDependencies(store: Store, at: Target): void {
  if (pendingWorkQuestions(store, at).length > 0) {
    throw new StoreError("work-question-pending");
  }
}

/** `work start`: start a proposed or approved item. Starting a proposed item approves it. */
export function workStart(
  context: WorkContext,
  item: ItemRef,
  input: { readonly parent?: string; readonly dispatch?: string } = {},
): WorkOutput {
  const at = target(context, item);
  const actor = callerFor(context, at);
  requireStatus(at, OPEN_STATUSES, "work-not-open");
  let parent: { id: string; app: App } | null = null;
  if (input.parent !== undefined) {
    const ref = parseItemRef(context.apps, input.parent, "invalid-parent");
    const app = appNamed(context.apps, ref.app);
    if (readMainWorkFile(context.git, app, ref.id) === null) {
      throw new StoreError("parent-missing");
    }
    parent = { app, id: ref.id };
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
            equivalentWorkRefs(parent.app, parent.id).some(
              ({ repository }) => repository === prior.repository,
            )
          ? prior
          : storedWorkRef(store, parent.app, parent.id);
    return output(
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

/** `work commit`: record a stage commit of an open or done item. */
export function workCommit(
  context: WorkContext,
  item: ItemRef,
  input: { readonly stage: WorkStage; readonly sha: string; readonly ref?: string },
): WorkOutput {
  const at = target(context, item);
  const actor = callerFor(context, at);
  requireStatus(at, [...OPEN_STATUSES, "done"], "work-not-open");
  return withWorkWrite(context, at, (store, at) =>
    output(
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
  context: WorkContext,
  item: ItemRef,
  input: { readonly reason: string; readonly owner?: string },
): WorkOutput {
  const at = target(context, item);
  const actor = callerFor(context, at);
  const owner = input.owner ?? null;
  if (owner !== null && !Object.hasOwn(at.registry.roles, owner)) {
    throw new StoreError("owner-unregistered");
  }
  return withWorkWrite(context, at, (store, at) => {
    const written = blockWork(store, actor, { owner, reason: input.reason, ref: at.ref });
    return workActionNotice(store, at, actor, written, "blocked", owner);
  });
}

export function workUnblock(context: WorkContext, item: ItemRef): WorkOutput {
  const at = target(context, item);
  const actor = callerFor(context, at);
  return withWorkWrite(context, at, (store, at) =>
    output(store, at, unblockWork(store, actor, { ref: at.ref })),
  );
}

/**
 * The checkout an item's AI review reads: the caller's Git worktree, which must belong to the
 * checkout holding the item's app.
 */
export function reviewCheckout(context: WorkContext, app: App): string {
  let top: string;
  let checkout: string;
  try {
    top = realpathSync(context.git(context.cwd, ["rev-parse", "--show-toplevel"]).trim());
    checkout = realpathSync(repositoryRoot(context.git, context.cwd));
  } catch {
    throw new StoreError("work-checkout-unavailable");
  }
  if (checkout !== app.checkout) {
    throw new StoreError("work-checkout-mismatch");
  }
  return top;
}

export function workReviewSettings(context: WorkContext, item: ItemRef) {
  const at = target(context, item);
  const override = aiReviewOverride(at.file.fields["ai-review"]);
  return {
    effectiveHarness: () => resolveHarness(at.registry, at.owner),
    ...(override === undefined ? {} : { override }),
    root: reviewCheckout(context, item.app),
  };
}

export function workReady(context: WorkContext, item: ItemRef): WorkOutput {
  const at = target(context, item);
  const actor = callerFor(context, at);
  const root = reviewCheckout(context, item.app);
  return withWorkWrite(context, at, (store, at) => {
    requireAnsweredDependencies(store, at);
    const override = aiReviewOverride(at.file.fields["ai-review"]);
    requireAiReview({
      effectiveHarness: () => resolveHarness(at.registry, at.owner),
      ...(override === undefined ? {} : { override }),
      env: context.env,
      git: context.git,
      id: at.ref.id,
      reviewCommand: `coordination-kit work ai-review ${at.app.id}:${at.ref.id}`,
      root,
    });
    const written = readyWork(store, actor, { ref: at.ref });
    const parent = written.record.parent;
    if (written.duplicate || parent === null) {
      return output(store, at, written);
    }
    let app: App | undefined;
    try {
      app = appNamed(context.apps, parent.repository);
    } catch {
      app = undefined;
    }
    const file =
      app === undefined || app.reason !== null
        ? null
        : readMainWorkFile(context.git, app, parent.id);
    const owner =
      app !== undefined &&
      file !== null &&
      isOpen(file.status) &&
      readWorkRecord(store, storedWorkRef(store, app, parent.id))?.finishedAt == null
        ? canonicalOwner(app, file)
        : null;
    return workActionNotice(store, at, actor, written, "ready", owner);
  });
}

/** The commit that integrated the item: its last recorded merge, else the commit that set done. */
function mergeCommit(context: WorkContext, store: Store, at: Target): string {
  const recorded = readWorkRecord(store, at.ref)?.evidence.findLast(
    ({ stage }) => stage === "merged",
  )?.sha;
  const checkout = at.app.checkout!;
  const resolve = (rev: string) => {
    try {
      return context.git(checkout, ["rev-parse", "--verify", `${rev}^{commit}`]).trim();
    } catch {
      return null;
    }
  };
  let sha: string | null = recorded === undefined ? null : resolve(recorded);
  if (sha === null && at.file.status === "done") {
    try {
      sha =
        context
          .git(checkout, [
            "log",
            "-1",
            "--format=%H",
            "-G",
            "^status: *done",
            "refs/heads/main",
            "--",
            at.file.path,
          ])
          .trim() || null;
    } catch {
      sha = null;
    }
  }
  if (sha === null) {
    throw new ReasonedStoreError(
      "work-merge-unobserved",
      "integrate the item into main or record its merge with work commit",
    );
  }
  try {
    context.git(checkout, ["merge-base", "--is-ancestor", sha, "refs/heads/main"]);
  } catch {
    throw new StoreError("work-merge-not-on-main");
  }
  return sha;
}

/**
 * `work verify`: close an item. A done or open item needs its merge on `main`; with required
 * checks, `checks` must report them passed for that commit. The merge and verification are
 * recorded as stage evidence before the finish. A superseded item needs a successor on `main`.
 */
export async function workVerify(
  context: WorkContext,
  item: ItemRef,
  checks: (checkout: string, sha: string) => Promise<"passed" | "failed" | "pending" | "unknown">,
): Promise<WorkOutput> {
  const at = target(context, item);
  const actor = callerFor(context, at);
  requireStatus(at, [...OPEN_STATUSES, "done", "superseded"], "work-not-done");
  const status: FinishStatus = at.file.status === "superseded" ? "superseded" : "done";
  const successors = status === "superseded" ? mainSuccessors(context.git, at.app, at.ref.id) : [];
  if (status === "superseded" && successors.length === 0) {
    throw new StoreError("successor-missing");
  }
  const merged =
    status === "done"
      ? withStore(
          context,
          (store) =>
            mergeCommit(context, store, { ...at, ref: storedWorkRef(store, at.app, at.ref.id) }),
          false,
        )
      : null;
  if (merged !== null) {
    const state = await checks(at.app.checkout!, merged);
    if (state !== "passed") {
      throw new ReasonedStoreError("work-checks-unverified", `required checks are ${state}`);
    }
  }
  return withWorkWrite(context, at, (store, at) => {
    requireAnsweredDependencies(store, at);
    if (merged !== null) {
      const recorded = readWorkRecord(store, at.ref)?.evidence ?? [];
      for (const stage of ["merged", "verified"] as const) {
        if (!recorded.some((entry) => entry.stage === stage && entry.sha === merged)) {
          recordEvidence(store, actor, { evidenceRef: null, ref: at.ref, sha: merged, stage });
        }
      }
      if (
        at.file.fields.shipment !== undefined &&
        readWorkRecord(store, at.ref)?.finishedAt == null &&
        !workShipmentVerified(context.git, at.app, store, at.ref.id)
      ) {
        throw new ReasonedStoreError(
          "work-shipment-unverified",
          "record the shipment with work commit --stage, then retry",
        );
      }
    }
    return output(
      store,
      at,
      finishWork(store, actor, { owner: at.owner, ref: at.ref, status, successors }),
    );
  });
}

/** `work cancel`: close an item whose work file on `main` says cancelled. */
export function workCancel(context: WorkContext, item: ItemRef): WorkOutput {
  const at = target(context, item);
  const actor = callerFor(context, at);
  requireStatus(at, ["cancelled"], "work-not-cancelled");
  return withWorkWrite(context, at, (store, at) =>
    output(
      store,
      at,
      finishWork(store, actor, {
        owner: at.owner,
        ref: at.ref,
        status: "cancelled",
        successors: [],
      }),
    ),
  );
}

interface ShowOutput {
  readonly schema: 1;
  readonly app: string;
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

export function workShow(context: WorkContext, item: ItemRef): ShowOutput {
  const at = target(context, item);
  return withStore(
    context,
    (store) => {
      const pendingQuestions = pendingWorkQuestions(store, at);
      const holds = workHolds(context, store, at);
      const previous = equivalentWorkRefs(at.app, at.ref.id)[1];
      const view = previous ? readRepositoryWork(store, at.ref, previous) : undefined;
      const record = view === undefined ? readWorkRecord(store, at.ref) : view.record;
      const children = view?.children ?? [];
      return {
        app: at.app.id,
        ...(record === null && children.length > 0 ? { children } : {}),
        holds,
        id: at.ref.id,
        owner: at.owner,
        ...(pendingQuestions.length === 0 ? {} : { pendingQuestions }),
        record,
        schema: 1 as const,
        workFile: { path: at.file.path, status: at.file.status, title: at.file.title },
      };
    },
    false,
  );
}

export function workHistoryOf(
  context: WorkContext,
  item: ItemRef,
): {
  readonly schema: 1;
  readonly app: string;
  readonly id: string;
  readonly events: readonly WorkHistoryEntry[];
} {
  const at = target(context, item);
  return withStore(
    context,
    (store) => {
      const events = equivalentWorkRefs(at.app, at.ref.id)
        .flatMap((ref) => workHistory(store, ref))
        .sort((a, b) => a.seq - b.seq);
      return { app: at.app.id, events, id: at.ref.id, schema: 1 as const };
    },
    false,
  );
}

/** A decision record as `graph` reads it. */
interface StoreDecision {
  readonly id: string;
  readonly work: string;
  readonly question: string | null;
  readonly by: string | null;
  readonly at: string | null;
  readonly role: string | null;
  readonly supersedes: string | null;
  readonly text: string | null;
}

/**
 * The store's decision records through `listDecisions`. A decision ID here is `D<n>`; the record's
 * `<work>/D<n>` and `supersedes` keep their full form. Decisions record no app: work IDs carry
 * their app's prefix.
 */
export function storeDecisions(store: Pick<Store, "index">): StoreDecision[] {
  return listDecisions(store).map((decision) => ({
    at: decision.at,
    by: decision.by,
    id: decision.id.slice(decision.id.lastIndexOf("/") + 1),
    question: decision.question,
    role: decision.role,
    supersedes: decision.supersedes,
    text: decision.text,
    work: decision.work,
  }));
}
