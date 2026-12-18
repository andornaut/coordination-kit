// Work-file items: the work file on the app's local default branch (`main` unless configured)
// names the owner and status, and the store records live progress. Each write is the caller's:
// the calling session's role, which must be the item's owner, or from a plain shell the operator.
import { realpathSync } from "node:fs";

import type { ForgeCi } from "../adapters/forge/index.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { type GitRunner, repositoryRoot } from "../core/git.ts";
import { resolveHarness } from "../registry/resolve.ts";
import type { Registry } from "../registry/schema.ts";
import { workShipmentVerified } from "../status/collect.ts";
import { registeredRole } from "../store/addresses.ts";
import { registry, withStore as withStoreService } from "../store/context.ts";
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
  appCheckout,
  appGitFailed,
  appNamed,
  defaultBranchRef,
  type ItemRef,
  listApps,
  resolveItem,
  workDirectory,
  workFilePath,
} from "./apps.ts";
import type { WorkContext } from "./context.ts";
import { errorText, failureReason } from "./failure.ts";

interface MainWorkFile {
  readonly path: string;
  readonly fields: Readonly<Record<string, FrontMatterValue>>;
  readonly text: string;
  readonly status: string | null;
  readonly title: string | null;
}

/**
 * `<app path>/docs/work/<id>.md` as committed on the checkout's default branch, or null when the
 * checkout cannot be read, the branch has no commit or it has no such path. A path that is not a
 * regular file, a file without valid front matter or naming another ID, and a Git failure reading
 * it are `work-file-invalid`, whose reason names the cause.
 */
export function readMainWorkFile(git: GitRunner, app: App, id: string): MainWorkFile | null {
  const path = workFilePath(app, id);
  if (app.checkout === null) {
    return null;
  }
  const ref = defaultBranchRef(app);
  const invalid = (reason: string) =>
    new ReasonedStoreError("work-file-invalid", failureReason(`${path} on ${ref}: ${reason}`));
  let text: string;
  try {
    // An unborn or absent default branch holds no work files.
    const tip = git(app.checkout, ["for-each-ref", "--format=%(refname) %(objectname)", ref])
      .split("\n")
      .find((line) => line.startsWith(`${ref} `))
      ?.slice(ref.length + 1);
    if (tip === undefined) {
      return null;
    }
    const entry = git(app.checkout, ["ls-tree", "--full-tree", tip, "--", path]);
    if (entry === "") {
      return null;
    }
    const object = /^100(?:644|755) blob ([0-9a-f]+)\t/u.exec(entry)?.[1];
    if (object === undefined) {
      throw invalid("not a regular file");
    }
    text = git(app.checkout, ["cat-file", "blob", object]);
  } catch (error) {
    if (error instanceof StoreError) {
      throw error;
    }
    throw invalid(errorText(error));
  }
  const parsed = parseFrontMatter(text);
  if (parsed === null) {
    throw invalid("no front matter");
  }
  if (parsed.problems.length > 0) {
    throw invalid(parsed.problems.join("; "));
  }
  const { fields } = parsed;
  const value = (key: string) => (typeof fields[key] === "string" ? fields[key] : null);
  if (value("id") !== id) {
    throw invalid(`id is ${value("id") ?? "missing"}, not ${id}`);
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

/** The canonical owner of an open work item at the time of a message transfer. */
export function openWorkTransferTarget(
  git: GitRunner,
  layout: Layout,
  ref: WorkRef,
): { owner: string; ref: WorkRef } {
  let app: App;
  try {
    app = appNamed(listApps(git, layout), ref.repository);
  } catch {
    throw new StoreError("app-unknown");
  }
  appCheckout(app);
  const file = readMainWorkFile(git, app, ref.id);
  if (file === null || !isOpen(file.status)) {
    throw new StoreError("message-transfer-target-not-live");
  }
  const owner = canonicalOwner(app, file);
  if (owner === null) {
    throw new StoreError("owner-unresolved");
  }
  return { owner, ref: { id: ref.id, repository: app.id } };
}

/**
 * The work files on the app's local default branch whose `supersedes` (one ID or a list) names `id`, in ID
 * order. One `git grep` for the ID narrows the candidates, which are then parsed. The item's own
 * file always matches, so a failing grep is a checkout error.
 */
function mainSuccessors(git: GitRunner, app: App, id: string): string[] {
  const branch = defaultBranchRef(app);
  const prefix = `${branch}:`;
  const directory = `${workDirectory(app)}/`;
  let listing: string;
  try {
    listing = git(app.checkout!, ["grep", "-z", "-l", "-F", "-e", id, branch, "--", directory]);
  } catch (error) {
    throw appGitFailed(error);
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

/** A work item of either kind, as holds and question fences cover it. */
export interface FencedItem {
  readonly app: App;
  readonly ref: WorkRef;
  readonly owner: string;
}

function workHolds(context: WorkContext, store: Store, at: FencedItem): readonly CoveringHold[] {
  const holds = (context.holds ?? storeHolds)(store, at.ref, holdCover(at));
  return [...new Map(holds.map((hold) => [hold.id, hold])).values()];
}

/** A hold covers an item through its owner role and through its app. */
function holdCover(at: FencedItem): HoldCover {
  return { appId: at.app.id, owner: at.owner };
}

/** Refuse an item a work, role or app hold covers (`work-held`). */
export function requireUnheld(context: WorkContext, store: Store, at: FencedItem): void {
  if (workHolds(context, store, at).length > 0) {
    throw new StoreError("work-held");
  }
}

function target(context: WorkContext, item: ItemRef): Target {
  const roles = registry(context);
  appCheckout(item.app);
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
  return withStore(context, (store) => store.transaction(() => write(store, target)));
}

function withStore<T>(context: WorkContext, body: (store: Store) => T, createMissing = true): T {
  const store = createMissing
    ? Store.forLayout(context, context.layout)
    : (Store.readLayout(context, context.layout) ?? Store.open(READ_ONLY_CLOCK, MEMORY));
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

function output(at: Target, written: WorkWrite): WorkOutput {
  return {
    app: at.app.id,
    duplicate: written.duplicate,
    id: at.ref.id,
    owner: at.owner,
    record: written.record,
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
  const result = output(at, written);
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

function pendingWorkQuestions(store: Store, at: Pick<FencedItem, "ref">): string[] {
  return [...new Set(dependentQuestions(store, at.ref))];
}

/** Refuse an item a pending `question open --depends-on` fences (`work-question-pending`). */
export function requireAnsweredDependencies(store: Store, at: Pick<FencedItem, "ref">): void {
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
    parent = resolveItem(context.git, context.apps, context.cwd, input.parent, "invalid-parent");
    if (readMainWorkFile(context.git, parent.app, parent.id) === null) {
      throw new StoreError("parent-missing");
    }
  }
  return withWorkWrite(context, at, (store, at) => {
    requireUnheld(context, store, at);
    requireAnsweredDependencies(store, at);
    const prior = parent === null ? null : (readWorkRecord(store, at.ref)?.parent ?? null);
    const parentRef =
      parent === null
        ? null
        : prior?.id === parent.id && prior.repository === parent.app.id
          ? prior
          : { id: parent.id, repository: parent.app.id };
    return output(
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
  const owner =
    input.owner === undefined
      ? null
      : registeredRole(context.layout, at.registry, input.owner, "owner-unregistered");
  return withWorkWrite(context, at, (store, at) => {
    const written = blockWork(store, actor, { owner, reason: input.reason, ref: at.ref });
    return workActionNotice(store, at, actor, written, "blocked", owner);
  });
}

export function workUnblock(context: WorkContext, item: ItemRef): WorkOutput {
  const at = target(context, item);
  const actor = callerFor(context, at);
  return withWorkWrite(context, at, (store, at) =>
    output(at, unblockWork(store, actor, { ref: at.ref })),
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

/**
 * The AI review of a work-file item: the policy and the item's work file on the app's default
 * branch, and the candidate in the caller's checkout.
 */
function reviewInput(context: WorkContext, at: Target, root: string) {
  const override = aiReviewOverride(at.file.fields["ai-review"]);
  return {
    effectiveHarness: () => resolveHarness(at.registry, at.owner),
    ...(override === undefined ? {} : { override }),
    env: context.env,
    git: context.git,
    id: at.ref.id,
    root,
    target: defaultBranchRef(at.app),
    workFile: at.file.path,
  };
}

export function workReviewSettings(context: WorkContext, item: ItemRef) {
  return reviewInput(context, target(context, item), reviewCheckout(context, item.app));
}

export function workReady(
  context: WorkContext,
  item: ItemRef,
  input: { readonly summary?: string; readonly evidence?: readonly string[] } = {},
): WorkOutput {
  const at = target(context, item);
  const actor = callerFor(context, at);
  const root = reviewCheckout(context, item.app);
  return withWorkWrite(context, at, (store, at) => {
    requireAnsweredDependencies(store, at);
    requireAiReview({
      ...reviewInput(context, at, root),
      reviewCommand: `coordination-kit work ai-review ${at.app.id}:${at.ref.id}`,
    });
    const written = readyWork(store, actor, { ...input, ref: at.ref });
    const parent = written.record.parent;
    if (written.duplicate || parent === null) {
      return output(at, written);
    }
    let app: App | undefined;
    try {
      app = appNamed(context.apps, parent.repository);
    } catch {
      app = undefined;
    }
    // The parent's notice is best effort: an unreadable parent file sends none.
    let file: MainWorkFile | null = null;
    try {
      file =
        app === undefined || app.reason !== null
          ? null
          : readMainWorkFile(context.git, app, parent.id);
    } catch (error) {
      if (!(error instanceof StoreError)) {
        throw error;
      }
    }
    const owner =
      app !== undefined &&
      file !== null &&
      isOpen(file.status) &&
      readWorkRecord(store, { id: parent.id, repository: app.id })?.finishedAt == null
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
            defaultBranchRef(at.app),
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
      "integrate the item into its default branch or record its merge with work commit",
    );
  }
  try {
    context.git(checkout, ["merge-base", "--is-ancestor", sha, defaultBranchRef(at.app)]);
  } catch {
    throw new StoreError("work-merge-not-on-main");
  }
  return sha;
}

/** CI runs on the merge that failed or still run: problems a later `work verify` may clear. */
interface UnverifiedOutput {
  readonly schema: 1;
  readonly app: string;
  readonly id: string;
  readonly owner: string;
  readonly workFile: { readonly path: string; readonly status: string | null };
  readonly ci: ForgeCi;
}

/**
 * `work verify`: close an item. A done or open item needs its merge on the default branch, and
 * every CI run that `ci` reports on that commit after its wait must have passed, else the item
 * stays open and the result reports the runs under `ci`; `ci` reports nothing for an app without
 * a forge. The merge and verification are recorded as stage evidence before the finish. A
 * superseded item needs a successor there.
 */
export async function workVerify(
  context: WorkContext,
  item: ItemRef,
  ci: (sha: string) => Promise<undefined>,
): Promise<WorkOutput>;
export async function workVerify(
  context: WorkContext,
  item: ItemRef,
  ci: (sha: string) => Promise<ForgeCi | undefined>,
): Promise<WorkOutput | UnverifiedOutput>;
export async function workVerify(
  context: WorkContext,
  item: ItemRef,
  ci: (sha: string) => Promise<ForgeCi | undefined>,
): Promise<WorkOutput | UnverifiedOutput> {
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
      ? withStore(context, (store) => mergeCommit(context, store, at), false)
      : null;
  if (merged !== null) {
    const reading = await ci(merged);
    if (reading !== undefined && reading.state !== "passed") {
      return {
        app: at.app.id,
        ci: reading,
        id: at.ref.id,
        owner: at.owner,
        schema: 1,
        workFile: { path: at.file.path, status: at.file.status },
      };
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
      at,
      finishWork(store, actor, { owner: at.owner, ref: at.ref, status, successors }),
    );
  });
}

/** `work cancel`: close an item whose work file on the default branch says cancelled. */
export function workCancel(context: WorkContext, item: ItemRef): WorkOutput {
  const at = target(context, item);
  const actor = callerFor(context, at);
  requireStatus(at, ["cancelled"], "work-not-cancelled");
  return withWorkWrite(context, at, (store, at) =>
    output(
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
  /** Null for a store record without a work file that records no owner. */
  readonly owner: string | null;
  /** Null for a store record whose work file is no longer on the default branch. */
  readonly workFile: {
    readonly path: string;
    readonly status: string | null;
    readonly title: string | null;
  } | null;
  /** Null when the store has no record of the item. */
  readonly record: WorkRecord | null;
  readonly holds: readonly CoveringHold[];
  readonly pendingQuestions?: readonly string[];
}

/** A store record whose work file is missing, as `status` lists it; else `work-file-missing`. */
function showRecord(context: WorkContext, item: ItemRef, missing: StoreError): ShowOutput {
  const ref = checkRef({ id: item.id, repository: item.app.id });
  return withStore(
    context,
    (store) => {
      const record = readWorkRecord(store, ref);
      if (record === null) {
        throw missing;
      }
      const pendingQuestions = pendingWorkQuestions(store, { ref });
      const holds =
        record.owner === null
          ? []
          : workHolds(context, store, { app: item.app, owner: record.owner, ref });
      return {
        app: item.app.id,
        holds,
        id: ref.id,
        owner: record.owner,
        ...(pendingQuestions.length === 0 ? {} : { pendingQuestions }),
        record,
        schema: 1 as const,
        workFile: null,
      };
    },
    false,
  );
}

export function workShow(context: WorkContext, item: ItemRef): ShowOutput {
  let at: Target;
  try {
    at = target(context, item);
  } catch (error) {
    if (error instanceof StoreError && error.code === "work-file-missing") {
      return showRecord(context, item, error);
    }
    throw error;
  }
  return withStore(
    context,
    (store) => {
      const pendingQuestions = pendingWorkQuestions(store, at);
      const holds = workHolds(context, store, at);
      const record = readWorkRecord(store, at.ref);
      return {
        app: at.app.id,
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
      const events = workHistory(store, at.ref);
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
