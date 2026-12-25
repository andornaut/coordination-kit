// Work-file items: the work file on the app's local default branch (`main` unless configured)
// names the owner crew and status, and the store records live progress and the session each item
// is assigned to. Each write is the caller's: a session of the item's owner crew, or from a plain
// shell the operator.
import type { ForgeCi } from "../adapters/forge/index.ts";
import type { Layout } from "../core/configuration/layout.ts";
import type { GitRunner } from "../core/git.ts";
import { crewLead, sessionNamed } from "../registry/crews.ts";
import type { Registry } from "../registry/schema.ts";
import { registeredRecipient } from "../store/addresses.ts";
import { openStore, registry, withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { wakeOwner } from "../store/messages/service.ts";
import { sendWorkAction, type WorkAction } from "../store/messages/workActions.ts";
import {
  identifyCaller,
  isOperator,
  rootCaller,
  type SessionActor,
} from "../store/sessions/identity.ts";
import { mayHold, namedStates, type RunState, shownRunning } from "../store/sessions/running.ts";
import {
  type Actor,
  ReasonedStoreError,
  reasonLine,
  StoreError,
  type WorkRef,
} from "../store/types.ts";
import {
  blockWork,
  checkRef,
  dropWork,
  FINISH_STATUSES,
  type FinishStatus,
  finishWork,
  readWorkRecord,
  readyWork,
  type Taker,
  takeWork,
  unblockWork,
  workHistory,
  type WorkHistoryEntry,
  type WorkRecord,
  type WorkWrite,
} from "../store/work-records/work.ts";
import { OPEN_STATUSES } from "../workfiles/files.ts";
import { workOwner } from "../workfiles/owner.ts";
import { aiReviewOverride, needsAiReview, requireAiReview } from "./aiReview.ts";
import {
  type App,
  appCheckout,
  appNamed,
  defaultBranchRef,
  type ItemRef,
  listApps,
  resolveItem,
  workFilePath,
} from "./apps.ts";
import {
  committedCovers,
  isOpen,
  mainSuccessors,
  type MainWorkFile,
  readMainWorkFile,
  releasedCommit,
} from "./committed.ts";
import type { WorkContext } from "./context.ts";
import { failureReason } from "./failure.ts";
import { callerWorktree, itemWorktree, listedWorktree } from "./worktree.ts";

/** The crew that owns an open work item; a missing or closed item is `work-not-open`. */
export function openWorkTarget(
  git: GitRunner,
  layout: Layout,
  ref: WorkRef,
): { owner: string; ref: WorkRef } {
  let app: App;
  try {
    app = appNamed(listApps(git, layout), ref.repository);
  } catch {
    throw new ReasonedStoreError("app-unknown", reasonLine(ref.repository));
  }
  appCheckout(app);
  const file = readMainWorkFile(git, app, ref.id);
  if (file === null || !isOpen(file.status)) {
    throw new StoreError("work-not-open");
  }
  const owner = workOwner(app, file.fields);
  if (owner === null) {
    throw new StoreError("owner-unresolved");
  }
  return { owner, ref: { id: ref.id, repository: app.id } };
}

interface Target {
  readonly registry: Registry;
  readonly app: App;
  readonly file: MainWorkFile;
  readonly ref: WorkRef;
  readonly owner: string;
}

/**
 * `work-file-missing`: the item has no work file committed on the app's default branch. A file
 * that is only in a working tree or on another branch does not count. The reason says when
 * the summaries on that branch cover the item.
 */
function workFileMissing(git: GitRunner, app: App, id: string): ReasonedStoreError {
  return new ReasonedStoreError(
    "work-file-missing",
    failureReason(
      committedCovers(git, app)?.has(id)
        ? `docs/summaries of app ${app.id} covers this work; ` +
            `${workFilePath(app, id)} is in the Git history`
        : `${workFilePath(app, id)} is not committed on branch ${app.branch} of app ${app.id}; ` +
            "a work file counts once it is committed there",
    ),
  );
}

function target(context: WorkContext, item: ItemRef): Target {
  const crews = registry(context);
  appCheckout(item.app);
  const ref = checkRef({ id: item.id, repository: item.app.id });
  const file = readMainWorkFile(context.git, item.app, item.id);
  if (file === null) {
    throw workFileMissing(context.git, item.app, item.id);
  }
  const owner = workOwner(item.app, file.fields);
  if (owner === null) {
    throw new StoreError("owner-unresolved");
  }
  return { app: item.app, file, owner, ref, registry: crews };
}

/** The caller, who must be the item's owner unless the caller is the operator. */
function callerFor(context: WorkContext, at: Target): Actor {
  const caller = identifyCaller(at.registry, context.env, context.layout);
  if (!isOperator(caller) && caller.crew !== at.owner) {
    throw new StoreError("owner-mismatch");
  }
  return caller;
}

function withWorkWrite<T>(context: WorkContext, write: (store: Store) => T): T {
  const store = openStore(context);
  try {
    return store.transaction(() => write(store));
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
  readonly record: RecordView;
  /** The message the change sent: to a crew, or to one session of it. */
  readonly notice?: {
    readonly id: string;
    readonly recipient: string;
    readonly session?: string;
  };
  /** The next command for the caller, or null. */
  readonly next: string | null;
}

/** A work record as outputs print it: `work take` and `work show` print its assignment apart. */
type RecordView = Omit<WorkRecord, "assignee" | "previous">;

function recordView(record: WorkRecord): RecordView {
  const view: Partial<Record<keyof WorkRecord, unknown>> = { ...record };
  delete view.assignee;
  delete view.previous;
  return view as RecordView;
}

/** `APP:WORK_ID`, as commands name an item. */
function itemName(at: { readonly app: App; readonly ref: WorkRef }): string {
  return `${at.app.id}:${at.ref.id}`;
}

function output(at: Target, written: WorkWrite, next: string | null = null): WorkOutput {
  return {
    app: at.app.id,
    duplicate: written.duplicate,
    id: at.ref.id,
    next,
    owner: at.owner,
    record: recordView(written.record),
    schema: 1,
    workFile: { path: at.file.path, status: at.file.status },
  };
}

/** Whether the named session runs: false once it left. */
async function sessionRunning(
  context: WorkContext,
  registry: Registry,
  name: string,
): Promise<RunState> {
  return (await namedStates(context, registry, [name]))(name);
}

/**
 * What `work take` and `work show` add: the assignment, the branch and the worktree. The calling
 * session `self` runs this command, so it runs without a probe.
 */
async function placement(
  context: WorkContext,
  at: { readonly app: App; readonly ref: WorkRef; readonly registry: Registry },
  record: WorkRecord | null,
  self: string | null = null,
) {
  const holder = record?.assignee ?? null;
  return {
    assignee:
      holder === null
        ? null
        : {
            ...holder,
            running:
              holder.session === self ||
              shownRunning(await sessionRunning(context, at.registry, holder.session)),
          },
    previous: record?.previous ?? [],
    ...itemWorktree(context.git, at.app, at.ref.id),
  };
}

function workActionNotice(
  store: Store,
  at: Target,
  actor: Actor,
  written: WorkWrite,
  action: WorkAction,
  recipient: string | null,
  next: string | null,
): WorkOutput {
  const result = output(at, written, next);
  if (
    written.duplicate ||
    recipient === null ||
    recipient === actor.crew ||
    crewLead(at.registry, recipient) === undefined
  ) {
    return result;
  }
  // The transition and its message commit together. A replay can never generate a second notice.
  const message = sendWorkAction(store, actor, at.ref, action, recipient);
  return { ...result, notice: { id: message, recipient } };
}

/** Wake the recipient of the result's notice, once the transition and the notice are durable. */
async function wakeWorkNotice(context: WorkContext, result: WorkOutput): Promise<WorkOutput> {
  const { notice } = result;
  if (notice !== undefined) {
    await withStore(context, (store) => wakeOwner(context, store, notice.recipient));
  }
  return result;
}

function requireStatus(at: Target, statuses: readonly string[], code: string): void {
  if (!statuses.includes(at.file.status ?? "")) {
    throw new StoreError(code);
  }
}

/**
 * The session a take assigns the item to: the caller, or the one `--session` names for the operator,
 * a session of the app at `.` or one of the owner crew.
 */
function taker(
  context: WorkContext,
  at: Target,
  name: string | undefined,
): {
  readonly actor: Actor;
  readonly session: Taker;
} {
  if (name === undefined) {
    const actor = callerFor(context, at);
    if (isOperator(actor)) {
      throw new ReasonedStoreError(
        "session-required",
        "run work take in an agent session, or name one from a plain shell with --session NAME",
      );
    }
    const { session } = actor as SessionActor;
    return { actor, session: sessionNamed(at.registry, session)! };
  }
  const actor = identifyCaller(at.registry, context.env, context.layout);
  if (actor.crew !== at.owner) {
    rootCaller(context.layout, actor);
  }
  const session = sessionNamed(at.registry, name);
  if (session === undefined) {
    throw new ReasonedStoreError("session-unknown", reasonLine(name));
  }
  if (session.crew !== at.owner) {
    throw new StoreError("owner-mismatch");
  }
  return { actor, session };
}

/**
 * `work take`: assign a proposed or approved item to the caller, or to the session `--session`
 * names. The first take starts the item and approves a proposed one. An item another session has is
 * `work-taken` while that session runs and `work-assignee-unknown` when that cannot be told;
 * `reassign` takes it anyway.
 */
export async function workTake(
  context: WorkContext,
  item: ItemRef,
  input: { readonly parent?: string; readonly session?: string; readonly reassign?: boolean } = {},
) {
  const at = target(context, item);
  const { actor, session } = taker(context, at, input.session);
  requireStatus(at, OPEN_STATUSES, "work-not-open");
  let parent: { id: string; app: App } | null = null;
  if (input.parent !== undefined) {
    parent = resolveItem(context.git, context.apps, context.cwd, input.parent);
    if (readMainWorkFile(context.git, parent.app, parent.id) === null) {
      throw new StoreError("parent-missing");
    }
  }
  const self = isOperator(actor) ? null : (actor as SessionActor).session;
  const holder = await withStore(context, (store) => readWorkRecord(store, at.ref)?.assignee, {
    existingOnly: true,
  });
  // The holder may give its own item away.
  if (
    holder != null &&
    holder.session !== session.name &&
    holder.session !== self &&
    input.reassign !== true
  ) {
    const running = await sessionRunning(context, at.registry, holder.session);
    if (mayHold(running)) {
      throw new ReasonedStoreError(
        running === null ? "work-assignee-unknown" : "work-taken",
        reasonLine(holder.session),
      );
    }
  }
  const { notice, written } = withWorkWrite(context, (store) => {
    const taken = takeWork(store, actor, {
      holder: holder?.session ?? null,
      owner: at.owner,
      parent: parent === null ? null : { id: parent.id, repository: parent.app.id },
      ref: at.ref,
      session,
    });
    // A session given the item by another learns of it from a message in the same transaction.
    const id =
      taken.duplicate || session.name === self
        ? null
        : sendWorkAction(store, actor, at.ref, "taken", at.owner, session.name);
    return {
      notice: id === null ? {} : { notice: { id, recipient: at.owner, session: session.name } },
      written: taken,
    };
  });
  const placed = await placement(context, at, written.record, self);
  const checkout = at.app.checkout!;
  // Git refuses to add a worktree for a branch while it lists one whose folder is gone.
  const stale =
    placed.branch !== null &&
    placed.worktree === null &&
    listedWorktree(context.git, checkout, at.ref.id) !== undefined;
  const add = `git -C ${checkout} worktree add`;
  const next =
    placed.worktree !== null
      ? afterChange(context, at)
      : placed.branch === null
        ? `${add} -b ${at.ref.id} .worktrees/${at.ref.id} ${at.app.branch}`
        : `${stale ? `git -C ${checkout} worktree prune && ` : ""}${add} .worktrees/${at.ref.id} ${at.ref.id}`;
  const result = await wakeWorkNotice(context, { ...output(at, written, next), ...notice });
  return { ...result, ...placed };
}

/** `work drop`: the item's assignee gives it up. Only it or the operator may. */
export function workDrop(context: WorkContext, item: ItemRef): WorkOutput {
  const at = target(context, item);
  const actor = callerFor(context, at);
  return withWorkWrite(context, (store) => {
    const holder = readWorkRecord(store, at.ref)?.assignee ?? null;
    if (
      holder !== null &&
      !isOperator(actor) &&
      holder.session !== (actor as SessionActor).session
    ) {
      throw new ReasonedStoreError("work-taken", reasonLine(holder.session));
    }
    return output(at, dropWork(store, actor, { ref: at.ref }));
  });
}

/** `work block`: record the block and wake the crew `owner` names to clear it. */
export async function workBlock(
  context: WorkContext,
  item: ItemRef,
  input: { readonly reason: string; readonly owner?: string },
): Promise<WorkOutput> {
  const at = target(context, item);
  const actor = callerFor(context, at);
  const owner =
    input.owner === undefined
      ? null
      : registeredRecipient(context.layout, input.owner, "owner-unknown");
  const blocked = withWorkWrite(context, (store) => {
    const written = blockWork(store, actor, { owner, reason: input.reason, ref: at.ref });
    return workActionNotice(
      store,
      at,
      actor,
      written,
      "blocked",
      owner,
      `work unblock ${itemName(at)}`,
    );
  });
  return wakeWorkNotice(context, blocked);
}

export function workUnblock(context: WorkContext, item: ItemRef): WorkOutput {
  const at = target(context, item);
  const actor = callerFor(context, at);
  return withWorkWrite(context, (store) => {
    const written = unblockWork(store, actor, { ref: at.ref });
    const next =
      written.record.startedAt === null ? `work take ${itemName(at)}` : afterChange(context, at);
    return output(at, written, next);
  });
}

/**
 * The checkout an item's AI review reads: the caller's Git worktree, which must belong to the
 * checkout holding the item's app.
 */
function reviewCheckout(context: WorkContext, item: ItemRef): string {
  const { app } = item;
  const caller = callerWorktree(context);
  if (caller === null) {
    throw new StoreError("work-checkout-unavailable");
  }
  if (caller.checkout !== app.checkout) {
    let branch = "a detached HEAD";
    try {
      branch = `branch ${context.git(context.cwd, ["symbolic-ref", "--short", "HEAD"]).trim()}`;
    } catch {
      // A detached HEAD has no branch.
    }
    throw new ReasonedStoreError(
      "work-checkout-mismatch",
      failureReason(
        `expected a worktree of ${app.checkout ?? "the app's checkout"}, such as ` +
          `.worktrees/${item.id} on branch ${item.id}; found ${caller.top} on ${branch}`,
      ),
    );
  }
  return caller.top;
}

/**
 * The AI review of a work-file item: the policy and the item's work file on the app's default
 * branch, and the candidate in the caller's checkout.
 */
function reviewInput(context: WorkContext, at: Target, root: string) {
  const override = aiReviewOverride(at.file.fields["ai-review"]);
  return {
    layout: context.layout,
    leadHarness: () => crewLead(at.registry, at.owner)?.harness,
    ...(override === undefined ? {} : { override }),
    env: context.env,
    git: context.git,
    id: at.ref.id,
    root,
    target: defaultBranchRef(at.app),
    workFile: at.file.path,
  };
}

/** The command that follows the change itself: the AI review where one is due, else `work ready`. */
function afterChange(context: WorkContext, at: Target): string {
  return needsAiReview(reviewInput(context, at, at.app.checkout!))
    ? `work review ${itemName(at)}`
    : `work ready ${itemName(at)} --summary TEXT --evidence REF`;
}

export function workReviewSettings(context: WorkContext, item: ItemRef) {
  return reviewInput(context, target(context, item), reviewCheckout(context, item));
}

/**
 * The crew that owns the parent of a ready item, or null when the parent is closed. The parent's
 * notice is best effort: a parent whose app or work file cannot be read has no owner.
 */
function openParentOwner(context: WorkContext, store: Store, parent: WorkRef): string | null {
  let app: App;
  let file: MainWorkFile | null;
  try {
    app = appNamed(context.apps, parent.repository);
    file = app.reason === null ? readMainWorkFile(context.git, app, parent.id) : null;
  } catch (error) {
    if (error instanceof StoreError) {
      return null;
    }
    throw error;
  }
  return file !== null &&
    isOpen(file.status) &&
    readWorkRecord(store, { id: parent.id, repository: app.id })?.finishedAt == null
    ? workOwner(app, file.fields)
    : null;
}

/** `work ready`: record the item ready and wake the owner of its open parent to review it. */
export async function workReady(
  context: WorkContext,
  item: ItemRef,
  input: { readonly summary?: string; readonly evidence?: readonly string[] } = {},
): Promise<WorkOutput> {
  const at = target(context, item);
  const actor = callerFor(context, at);
  const root = reviewCheckout(context, item);
  const ready = withWorkWrite(context, (store) => {
    requireAiReview({
      ...reviewInput(context, at, root),
      reviewCommand: `coordination-kit work review ${itemName(at)}`,
    });
    const written = readyWork(store, actor, { ...input, ref: at.ref });
    const parent = written.record.parent;
    const next = `work close ${itemName(at)}`;
    if (written.duplicate || parent === null) {
      return output(at, written, next);
    }
    const owner = openParentOwner(context, store, parent);
    return workActionNotice(store, at, actor, written, "ready", owner, next);
  });
  return wakeWorkNotice(context, ready);
}

/** CI runs on the released commit that failed or still run: problems a later `work close` may clear. */
interface UnverifiedOutput extends Pick<
  WorkOutput,
  "app" | "id" | "owner" | "schema" | "workFile"
> {
  /** The runs, on the released commit or on the later commit whose CI covers it. */
  readonly ci: ForgeCi;
  /** The released commit. */
  readonly commit: string;
  readonly next: string;
}

/**
 * `work close`: close an item as its work file on the default branch says. A done item is
 * released: its commit is pushed and every CI run that `ci` reports on it after its wait passed,
 * else the item stays open and the result reports the runs under `ci`; `ci` reports nothing for an
 * app without a forge. The finish records the released commit. A superseded item needs a successor
 * there; a cancelled one closes.
 */
export async function workClose(
  context: WorkContext,
  item: ItemRef,
  ci: (sha: string) => Promise<undefined>,
): Promise<WorkOutput>;
export async function workClose(
  context: WorkContext,
  item: ItemRef,
  ci: (sha: string) => Promise<ForgeCi | undefined>,
): Promise<WorkOutput | UnverifiedOutput>;
export async function workClose(
  context: WorkContext,
  item: ItemRef,
  ci: (sha: string) => Promise<ForgeCi | undefined>,
): Promise<WorkOutput | UnverifiedOutput> {
  const at = target(context, item);
  const actor = callerFor(context, at);
  if (!(FINISH_STATUSES as readonly string[]).includes(at.file.status ?? "")) {
    throw new ReasonedStoreError(
      "work-not-done",
      "set status done, cancelled or superseded in the work file on the default branch",
    );
  }
  const status = at.file.status as FinishStatus;
  const successors = status === "superseded" ? mainSuccessors(context.git, at.app, at.ref.id) : [];
  if (status === "superseded" && successors.length === 0) {
    throw new StoreError("successor-missing");
  }
  const released = status === "done" ? releasedCommit(context.git, at.app, at.file.path) : null;
  if (released !== null) {
    const reading = await ci(released);
    if (reading !== undefined && reading.state !== "passed") {
      return {
        app: at.app.id,
        ci: reading,
        commit: released,
        id: at.ref.id,
        next: `work close ${itemName(at)}`,
        owner: at.owner,
        schema: 1,
        workFile: { path: at.file.path, status: at.file.status },
      };
    }
  }
  return withWorkWrite(context, (store) => {
    return output(
      at,
      finishWork(store, actor, {
        owner: at.owner,
        ref: at.ref,
        status,
        successors,
        ...(released === null ? {} : { sha: released }),
      }),
    );
  });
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
  readonly record: RecordView | null;
}

/** The item's target, or the `work-file-missing` refusal of an item without a work file. */
function targetIfPresent(
  context: WorkContext,
  item: ItemRef,
): { readonly at?: Target; readonly missing?: StoreError } {
  try {
    return { at: target(context, item) };
  } catch (error) {
    if (error instanceof StoreError && error.code === "work-file-missing") {
      return { missing: error };
    }
    throw error;
  }
}

/**
 * `work show`: the item's work file and store record, its assignment, branch and worktree. An item
 * whose work file is missing shows its store record, as `work list` lists it; without one it is
 * `work-file-missing`.
 */
export async function workShow(context: WorkContext, item: ItemRef) {
  const { at, missing } = targetIfPresent(context, item);
  const ref = at?.ref ?? checkRef({ id: item.id, repository: item.app.id });
  const { record, shown } = await withStore(
    context,
    (store) => {
      const record = readWorkRecord(store, ref);
      if (at === undefined && record === null) {
        throw missing!;
      }
      const owner = at?.owner ?? record!.owner;
      const shown: ShowOutput = {
        app: item.app.id,
        id: ref.id,
        owner,
        record: record === null ? null : recordView(record),
        schema: 1 as const,
        workFile:
          at === undefined
            ? null
            : { path: at.file.path, status: at.file.status, title: at.file.title },
      };
      return { record, shown };
    },
    { existingOnly: true },
  );
  const placed = at ?? { app: item.app, ref, registry: registry(context) };
  return { ...shown, ...(await placement(context, placed, record)) };
}

/** `work history`: the item's store events, also once its work file is deleted. */
export async function workHistoryOf(
  context: WorkContext,
  item: ItemRef,
): Promise<{
  readonly schema: 1;
  readonly app: string;
  readonly id: string;
  readonly events: readonly WorkHistoryEntry[];
}> {
  const { at, missing } = targetIfPresent(context, item);
  const ref = at?.ref ?? checkRef({ id: item.id, repository: item.app.id });
  return withStore(
    context,
    (store) => {
      if (missing !== undefined && readWorkRecord(store, ref) === null) {
        throw missing;
      }
      return { app: item.app.id, events: workHistory(store, ref), id: ref.id, schema: 1 as const };
    },
    { existingOnly: true },
  );
}
