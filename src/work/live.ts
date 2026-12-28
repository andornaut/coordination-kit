// Work-file items: the work file on the project's local default branch (`main` unless configured)
// names the owner role and status, and the store records live progress and the session each item
// is assigned to. Each write is the caller's: a session of the item's owner role, or from a plain
// shell the operator.
import type { ForgeCi } from "../adapters/forge/index.ts";
import { isOneOff, sessionNamer } from "../core/address.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { readUserConfig } from "../core/configuration/userConfig.ts";
import type { GitRunner } from "../core/git.ts";
import type { Harness, Registry } from "../registry/schema.ts";
import { leadAt, sessionNamed } from "../registry/sessions.ts";
import { oneSession, registeredRecipient } from "../store/addresses.ts";
import { openStore, registry, withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { wakeOwner } from "../store/messages/service.ts";
import { sendWorkAction, sendWorkClosed } from "../store/messages/workActions.ts";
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
import { type Author, gitAuthor } from "../store/work-records/author.ts";
import {
  blockWork,
  checkRef,
  dropWork,
  FINISH_STATUSES,
  type FinishStatus,
  finishWork,
  readWorkRecord,
  reviewWork,
  type Taker,
  takeWork,
  unblockWork,
  workHistory,
  type WorkHistoryEntry,
  type WorkRecord,
  type WorkReview,
  workText,
  type WorkWrite,
} from "../store/work-records/work.ts";
import { OPEN_STATUSES } from "../workfiles/files.ts";
import { workOwner } from "../workfiles/owner.ts";
import {
  committedCovers,
  doneCommit,
  indexInvalid,
  isOpen,
  mainSuccessors,
  type MainWorkFile,
  readMainWorkFile,
  requirePushed,
} from "./committed.ts";
import type { WorkContext } from "./context.ts";
import { failureReason } from "./failure.ts";
import { type Pulled, pullJournal } from "./journalSync.ts";
import { startWarning, type TakeWarning, UNCHECKED } from "./otherStart.ts";
import {
  type ItemRef,
  listProjects,
  type Project,
  projectCheckout,
  projectNamed,
  resolveItem,
  workFilePath,
} from "./projects.ts";
import { REVIEW_NEEDS, reviewRequest, reviewState } from "./review.ts";
import { reviewerOf, runReviewer } from "./reviewer.ts";
import { itemWorktree, listedWorktree, removalCommand } from "./worktree.ts";

/** The role that owns an open work item; a missing or closed item is `work-not-open`. */
export function openWorkTarget(
  git: GitRunner,
  layout: Layout,
  ref: WorkRef,
): { owner: string; ref: WorkRef } {
  const project = projectNamed(listProjects(git, layout), ref.repository);
  projectCheckout(project);
  const file = readMainWorkFile(git, project, ref.id);
  if (file === null || !isOpen(file.status)) {
    throw new StoreError("work-not-open");
  }
  const owner = workOwner(project, file.fields);
  if (owner === null) {
    throw new StoreError("owner-unresolved");
  }
  return { owner, ref: { id: ref.id, repository: project.id } };
}

interface Target {
  readonly registry: Registry;
  readonly project: Project;
  readonly file: MainWorkFile;
  readonly ref: WorkRef;
  readonly owner: string;
}

/**
 * `work-file-missing`: the item has no work file committed on the project's default branch. A file
 * that is only in a working tree or on another branch does not count. The reason says when
 * the summaries on that branch cover the item.
 */
function workFileMissing(git: GitRunner, project: Project, id: string): ReasonedStoreError {
  const covered = committedCovers(git, project);
  if (covered === null) {
    throw indexInvalid(`on ${project.branch}`);
  }
  return new ReasonedStoreError(
    "work-file-missing",
    failureReason(
      covered.has(id)
        ? `docs/summaries of project ${project.id} covers this work; ` +
            `${workFilePath(project, id)} is in the Git history`
        : `${workFilePath(project, id)} is not committed on branch ${project.branch} of project ${project.id}; ` +
            "a work file counts once it is committed there",
    ),
  );
}

function target(context: WorkContext, item: ItemRef): Target {
  const registered = registry(context);
  projectCheckout(item.project);
  const ref = checkRef({ id: item.id, repository: item.project.id });
  const file = readMainWorkFile(context.git, item.project, item.id);
  if (file === null) {
    throw workFileMissing(context.git, item.project, item.id);
  }
  const owner = workOwner(item.project, file.fields);
  if (owner === null) {
    throw new StoreError("owner-unresolved");
  }
  return { file, owner, project: item.project, ref, registry: registered };
}

/** The Git author of what this clone records about the item. */
function authorAt(context: WorkContext, { project }: Target): Author | undefined {
  return gitAuthor(context.git, project.checkout!);
}

/** The caller, who must be the item's owner unless the caller is the operator. */
function callerFor(context: WorkContext, at: Target): Actor {
  const caller = identifyCaller(at.registry, context.env, context.layout);
  if (!isOperator(caller) && caller.address !== at.owner) {
    if (isOneOff(caller.address!)) {
      throw new ReasonedStoreError(
        "owner-mismatch",
        "a session with a one-off task has no work items; its task is its message",
      );
    }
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
  readonly schema: 2;
  readonly project: string;
  readonly id: string;
  readonly owner: string;
  readonly workFile: { readonly path: string; readonly status: string | null };
  readonly duplicate: boolean;
  readonly record: RecordView;
  /** The message the change sent: to a role, or to one session of it. */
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

/** `PROJECT:WORK_ID`, as commands name an item. */
function itemName(at: { readonly project: Project; readonly ref: WorkRef }): string {
  return `${at.project.id}:${at.ref.id}`;
}

function output(at: Target, written: WorkWrite, next: string | null = null): WorkOutput {
  return {
    duplicate: written.duplicate,
    id: at.ref.id,
    next,
    owner: at.owner,
    project: at.project.id,
    record: recordView(written.record),
    schema: 2,
    workFile: { path: at.file.path, status: at.file.status },
  };
}

/** The item as its review reads it. */
const reviewItem = ({ file, project, ref }: Pick<Target, "file" | "project" | "ref">) => ({
  file,
  id: ref.id,
  project,
});

/** The command after the work on an item: its review where the project needs one, else its close. */
function afterWork(context: WorkContext, at: Target, record: WorkRecord): string {
  const { state = "passed" } = reviewState(context, reviewItem(at), record) ?? {};
  return `work ${state === "passed" ? "close" : "review"} ${itemName(at)}`;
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
  at: { readonly project: Project; readonly ref: WorkRef; readonly registry: Registry },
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
    ...itemWorktree(context.git, at.project, at.ref.id),
  };
}

/** The output of a change whose message `send` gives to `recipient`, unless that is the caller. */
function withNotice(
  at: Target,
  actor: Actor,
  written: WorkWrite,
  recipient: string | null,
  next: string | null,
  send: (recipient: string) => string,
): WorkOutput {
  const result = output(at, written, next);
  if (
    written.duplicate ||
    recipient === null ||
    recipient === actor.address ||
    leadAt(at.registry, recipient) === undefined
  ) {
    return result;
  }
  // The transition and its message commit together. A replay can never generate a second notice.
  return { ...result, notice: { id: send(recipient), recipient } };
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
 * The session a take assigns the item to: the caller. For the operator, and with `harness` also for
 * a session of the project at `.` or of the owner role, a session of the owner role; see
 * `oneSession`.
 */
function taker(
  context: WorkContext,
  at: Target,
  harness: Harness | undefined,
): {
  readonly actor: Actor;
  readonly session: Taker;
} {
  const actor = identifyCaller(at.registry, context.env, context.layout);
  if (harness === undefined && !isOperator(actor)) {
    const { session } = callerFor(context, at) as SessionActor;
    return { actor, session: sessionNamed(at.registry, session)! };
  }
  if (actor.address !== at.owner) {
    rootCaller(context.layout, actor);
  }
  return { actor, session: oneSession(at.registry, at.owner, harness) };
}

/** The journal that `work take` pulled, for the sync after it; kept out of the JSON report. */
export const pulledJournal = Symbol("pulledJournal");

/**
 * `work take`: assign a proposed or approved item to the caller, or to the owner role's session on
 * `harness`. The first take starts the item and approves a proposed one. An item another session has is
 * `work-taken` while that session runs and `work-assignee-unknown` when that cannot be told;
 * `reassign` takes it anyway. A project that enables `workSync` first imports the published work, and
 * a start by another person is a warning.
 */
export async function workTake(
  context: WorkContext,
  item: ItemRef,
  input: { readonly parent?: string; readonly harness?: Harness; readonly reassign?: boolean } = {},
) {
  const at = target(context, item);
  const { actor, session } = taker(context, at, input.harness);
  requireStatus(at, OPEN_STATUSES, "work-not-open");
  let parent: { id: string; project: Project } | null = null;
  if (input.parent !== undefined) {
    parent = resolveItem(context.git, context.projects, context.cwd, input.parent);
    if (readMainWorkFile(context.git, parent.project, parent.id) === null) {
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
        reasonLine(
          `${sessionNamer(at.registry.sessions)(holder.session)} has the item and ` +
            `${running === null ? "may run" : "runs"}; ` +
            `it can run work drop ${itemName(at)}, or take the item from it with --reassign`,
        ),
      );
    }
  }
  const pulled = await pullJournal(context, at.project);
  const author = authorAt(context, at);
  const { notice, warnings, written } = withWorkWrite(context, (store) => {
    const warnings = takeWarnings(store, at.ref, pulled, author);
    const taken = takeWork(store, actor, {
      author,
      holder: holder?.session ?? null,
      owner: at.owner,
      parent: parent === null ? null : { id: parent.id, repository: parent.project.id },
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
      warnings,
      written: taken,
    };
  });
  const placed = await placement(context, at, written.record, self);
  const checkout = at.project.checkout!;
  // Git refuses to add a worktree for a branch while it lists one whose folder is gone.
  const stale =
    placed.branch !== null &&
    placed.worktree === null &&
    listedWorktree(context.git, checkout, at.ref.id) !== undefined;
  const add = `git -C ${checkout} worktree add`;
  const next =
    placed.worktree !== null
      ? afterWork(context, at, written.record)
      : placed.branch === null
        ? `${add} -b ${at.ref.id} .worktrees/${at.ref.id} ${at.project.branch}`
        : `${stale ? `git -C ${checkout} worktree prune && ` : ""}${add} .worktrees/${at.ref.id} ${at.ref.id}`;
  const result = await wakeWorkNotice(context, { ...output(at, written, next), ...notice });
  return { ...result, ...placed, [pulledJournal]: pulled, warnings };
}

/** The warnings of a take, before it is recorded; none for a project that does not share its work. */
function takeWarnings(
  store: Store,
  ref: WorkRef,
  pulled: Pulled | null,
  me: Author | undefined,
): TakeWarning[] {
  if (pulled === null) {
    return [];
  }
  const failed = "failure" in pulled;
  const started = startWarning(store, ref, failed ? undefined : pulled.published.get(ref.id), me);
  return [...(failed ? [UNCHECKED] : []), ...(started === null ? [] : [started])];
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
      const holding = sessionNamer(at.registry.sessions)(holder.session);
      throw new ReasonedStoreError(
        "work-taken",
        reasonLine(`${holding} has the item; only that session or the operator can drop it`),
      );
    }
    return output(at, dropWork(store, actor, { ref: at.ref }));
  });
}

/** `work block`: record the block and wake the role `owner` names to clear it. */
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
  const author = authorAt(context, at);
  const blocked = withWorkWrite(context, (store) => {
    const written = blockWork(store, actor, { author, owner, reason: input.reason, ref: at.ref });
    return withNotice(at, actor, written, owner, `work unblock ${itemName(at)}`, (recipient) =>
      sendWorkAction(store, actor, at.ref, "blocked", recipient),
    );
  });
  return wakeWorkNotice(context, blocked);
}

export function workUnblock(context: WorkContext, item: ItemRef): WorkOutput {
  const at = target(context, item);
  const actor = callerFor(context, at);
  const author = authorAt(context, at);
  return withWorkWrite(context, (store) => {
    const written = unblockWork(store, actor, { author, ref: at.ref });
    const next =
      written.record.startedAt === null
        ? `work take ${itemName(at)}`
        : afterWork(context, at, written.record);
    return output(at, written, next);
  });
}

interface ReviewOutput extends Pick<WorkReview, "base" | "findings" | "head" | "verdict"> {
  readonly schema: 1;
  readonly project: string;
  readonly id: string;
  readonly next: string;
}

/**
 * `work review`: a fresh reviewer of the harness that the project's `review` names judges the
 * item's change, and the store records what it said. Nothing is recorded of a run that fails.
 */
export async function workReview(
  context: WorkContext,
  item: ItemRef,
  limits?: { readonly grace: number; readonly timeout: number },
): Promise<ReviewOutput> {
  const at = target(context, item);
  const actor = callerFor(context, at);
  if (context.layout.config.projects[at.project.id]?.review === undefined) {
    throw new ReasonedStoreError(
      "review-not-configured",
      reasonLine(`set projects.${at.project.id}.review in coordination-kit.json`),
    );
  }
  const user = readUserConfig();
  const reviewer = reviewerOf(user, context.layout, at.project.id);
  requireStatus(at, [...OPEN_STATUSES, "done"], "work-not-open");
  const record = await withStore(context, (store) => readWorkRecord(store, at.ref), {
    existingOnly: true,
  });
  if (record?.finishedAt != null) {
    throw new StoreError("work-finished");
  }
  const { change, prompt } = reviewRequest(context, reviewItem(at), record, user);
  const report = await runReviewer(context.env, reviewer, prompt, limits);
  const review = { ...change, ...report, harness: reviewer.harness };
  withWorkWrite(context, (store) => reviewWork(store, actor, { ref: at.ref, review }));
  return {
    base: change.base,
    head: change.head,
    ...report,
    id: at.ref.id,
    next: `work ${report.verdict === "pass" ? "close" : "review"} ${itemName(at)}`,
    project: at.project.id,
    schema: 1,
  };
}

/**
 * Refuse a done item with `review-required` unless a passing review covers its release, and return
 * the released commit that it covers. With `unreviewed`, a reason that only the operator may give,
 * return that reason to record.
 */
function requireReview(
  context: WorkContext,
  at: Target,
  actor: Actor,
  unreviewed: string | undefined,
  store: Store,
): { readonly commit?: string; readonly reason?: string } {
  if (unreviewed !== undefined) {
    if (!isOperator(actor)) {
      throw new ReasonedStoreError(
        "caller-unauthorized",
        "only the user closes work without its review, in a plain shell",
      );
    }
    workText(unreviewed, "reason-invalid");
  }
  const { commit, state = "passed" } =
    reviewState(context, reviewItem(at), readWorkRecord(store, at.ref)) ?? {};
  if (state === "passed") {
    return commit === undefined ? {} : { commit };
  }
  if (unreviewed === undefined) {
    throw new ReasonedStoreError(
      "review-required",
      reasonLine(`${REVIEW_NEEDS[state]}; run work review ${itemName(at)}`),
    );
  }
  return { reason: unreviewed };
}

/**
 * The role that owns the parent of a closed item, or null when the parent is closed too. The
 * parent's notice is best effort: a parent whose project or work file cannot be read has no owner.
 */
function openParentOwner(context: WorkContext, store: Store, parent: WorkRef): string | null {
  let project: Project;
  let file: MainWorkFile | null;
  try {
    project = projectNamed(context.projects, parent.repository);
    file = project.reason === null ? readMainWorkFile(context.git, project, parent.id) : null;
  } catch (error) {
    if (error instanceof StoreError) {
      return null;
    }
    throw error;
  }
  return file !== null &&
    isOpen(file.status) &&
    readWorkRecord(store, { id: parent.id, repository: project.id })?.finishedAt == null
    ? workOwner(project, file.fields)
    : null;
}

/**
 * CI runs on the released commit that failed or still run: problems a later `work close` may clear.
 */
interface UnverifiedOutput extends Pick<
  WorkOutput,
  "project" | "id" | "owner" | "schema" | "workFile"
> {
  /** The runs, on the released commit or on the later commit whose CI covers it. */
  readonly ci: ForgeCi;
  /** The released commit. */
  readonly commit: string;
  readonly next: string;
}

/**
 * `work close`: close an item as its work file on the default branch says. A done item is released:
 * its commit is pushed and every CI run that `ci` reports on it after its wait passed, else the
 * item stays open and the result reports the runs under `ci`; `ci` reports nothing for a project
 * without a forge. In a project that sets `review` it also needs its review; see `requireReview`.
 * The finish records the released commit, and is refused when the review no longer covers it after the wait.
 * A superseded item needs a successor
 * there; a cancelled one closes. The owner of its open parent gets a message. `next` removes the
 * item's worktree and branch, when they exist.
 */
export async function workClose(
  context: WorkContext,
  item: ItemRef,
  ci: (sha: string) => Promise<undefined>,
  unreviewed?: string,
): Promise<WorkOutput>;
export async function workClose(
  context: WorkContext,
  item: ItemRef,
  ci: (sha: string) => Promise<ForgeCi | undefined>,
  unreviewed?: string,
): Promise<WorkOutput | UnverifiedOutput>;
export async function workClose(
  context: WorkContext,
  item: ItemRef,
  ci: (sha: string) => Promise<ForgeCi | undefined>,
  unreviewed?: string,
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
  const successors =
    status === "superseded" ? mainSuccessors(context.git, at.project, at.ref.id) : [];
  if (status === "superseded" && successors.length === 0) {
    throw new StoreError("successor-missing");
  }
  const done = status === "done" ? doneCommit(context.git, at.project, at.file.path) : null;
  const review = (store: Store) => requireReview(context, at, actor, unreviewed, store);
  const { commit, reason } = await withStore(context, review, { existingOnly: true });
  const released = commit ?? done;
  if (released !== null) {
    requirePushed(context.git, at.project, released);
    const reading = await ci(released);
    if (reading !== undefined && reading.state !== "passed") {
      return {
        ci: reading,
        commit: released,
        id: at.ref.id,
        next: `work close ${itemName(at)}`,
        owner: at.owner,
        project: at.project.id,
        schema: 2,
        workFile: { path: at.file.path, status: at.file.status },
      };
    }
  }
  const next = removalCommand(context.git, at.project, at.ref.id);
  const author = authorAt(context, at);
  const closed = withWorkWrite(context, (store) => {
    // A review or a commit may have come in during the CI wait.
    if (review(store).commit !== commit) {
      throw new ReasonedStoreError(
        "review-required",
        reasonLine(
          `the reviewed release changed during the CI wait; run work close ${itemName(at)}`,
        ),
      );
    }
    const written = finishWork(store, actor, {
      author,
      owner: at.owner,
      ref: at.ref,
      status,
      successors,
      ...(released === null ? {} : { sha: released }),
      ...(reason === undefined ? {} : { unreviewed: reason }),
    });
    const { parent } = written.record;
    const owner = parent === null ? null : openParentOwner(context, store, parent);
    return withNotice(at, actor, written, owner, next, (recipient) =>
      sendWorkClosed(store, actor, at.ref, status, recipient),
    );
  });
  return wakeWorkNotice(context, closed);
}

interface ShowOutput {
  readonly schema: 2;
  readonly project: string;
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
  const ref = at?.ref ?? checkRef({ id: item.id, repository: item.project.id });
  const { record, shown } = await withStore(
    context,
    (store) => {
      const record = readWorkRecord(store, ref);
      if (at === undefined && record === null) {
        throw missing!;
      }
      const owner = at?.owner ?? record!.owner;
      const shown: ShowOutput = {
        id: ref.id,
        owner,
        project: item.project.id,
        record: record === null ? null : recordView(record),
        schema: 2 as const,
        workFile:
          at === undefined
            ? null
            : { path: at.file.path, status: at.file.status, title: at.file.title },
      };
      return { record, shown };
    },
    { existingOnly: true },
  );
  const review = at === undefined ? undefined : reviewState(context, reviewItem(at), record)?.state;
  const placed = at ?? { project: item.project, ref, registry: registry(context) };
  return {
    ...shown,
    ...(await placement(context, placed, record)),
    ...(review === undefined ? {} : { review }),
  };
}

/** `work history`: the item's store events, also once its work file is deleted. */
export async function workHistoryOf(
  context: WorkContext,
  item: ItemRef,
): Promise<{
  readonly schema: 2;
  readonly project: string;
  readonly id: string;
  readonly events: readonly WorkHistoryEntry[];
}> {
  const { at, missing } = targetIfPresent(context, item);
  const ref = at?.ref ?? checkRef({ id: item.id, repository: item.project.id });
  return withStore(
    context,
    (store) => {
      if (missing !== undefined && readWorkRecord(store, ref) === null) {
        throw missing;
      }
      return {
        events: workHistory(store, ref),
        id: ref.id,
        project: item.project.id,
        schema: 2 as const,
      };
    },
    { existingOnly: true },
  );
}
