// Work-file items: the work file on the app's local default branch (`main` unless configured)
// names the owner crew and status, and the store records live progress and the session each item
// is assigned to. Each write is the caller's: a session of the item's owner crew, or from a plain
// shell the operator.
import { realpathSync } from "node:fs";

import type { ForgeCi } from "../adapters/forge/index.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { type GitRunner, repositoryRoot } from "../core/git.ts";
import { crewLead, sessionNamed } from "../registry/crews.ts";
import type { Registry } from "../registry/schema.ts";
import { registeredCrew } from "../store/addresses.ts";
import { registry, withStore as withStoreService } from "../store/context.ts";
import { MEMORY, READ_ONLY_CLOCK, Store } from "../store/db.ts";
import { dependentQuestions } from "../store/decisions/codexQuestions.ts";
import { type CoveringHold, type HoldCover, storeHolds } from "../store/decisions/questions.ts";
import { wakeOwner } from "../store/decisions/questionService.ts";
import { sendWorkAction, type WorkAction } from "../store/messages/workActions.ts";
import {
  identifyCaller,
  isOperator,
  rootCaller,
  type SessionActor,
} from "../store/sessions/identity.ts";
import { runningSessions } from "../store/sessions/running.ts";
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

/** The work file's owner: an exact crew key of the app, else the app's resolved owner. */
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
  return openWorkTarget(git, layout, ref, "message-transfer-target-not-live");
}

/** The crew that owns an open work item; a missing or closed item refuses with `code`. */
export function openWorkTarget(
  git: GitRunner,
  layout: Layout,
  ref: WorkRef,
  code = "work-not-open",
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
    throw new StoreError(code);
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

/** A hold covers an item through its owner crew and through its app. */
function holdCover(at: FencedItem): HoldCover {
  return { appId: at.app.id, owner: at.owner };
}

/** Refuse an item a work, crew or app hold covers (`work-held`). */
export function requireUnheld(context: WorkContext, store: Store, at: FencedItem): void {
  if (workHolds(context, store, at).length > 0) {
    throw new StoreError("work-held");
  }
}

function target(context: WorkContext, item: ItemRef): Target {
  const crews = registry(context);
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
  return { app: item.app, file, owner, ref, registry: crews };
}

/** The caller, who must be the item's owner unless the caller is the operator. */
function callerFor(context: WorkContext, at: Target): Actor {
  const caller = identifyCaller(at.registry, context.env, context.layout);
  if (!isOperator(caller) && caller.crew !== at.owner) {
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

function withStore<T>(context: WorkContext, body: (store: Store) => T, existingOnly = false): T {
  const store = existingOnly
    ? (Store.readLayout(context, context.layout) ?? Store.open(READ_ONLY_CLOCK, MEMORY))
    : Store.forLayout(context, context.layout);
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
  readonly record: RecordView;
  readonly notice?: { readonly id: string; readonly recipient: string };
  /** The next command for the caller, or null. */
  readonly next: string | null;
}

/** A work record as outputs print it: `work take` and `work show` print its assignment apart. */
type RecordView = Omit<WorkRecord, "assignee" | "previous" | "takenFrom">;

function recordView(record: WorkRecord): RecordView {
  const view: Partial<Record<keyof WorkRecord, unknown>> = { ...record };
  delete view.assignee;
  delete view.previous;
  delete view.takenFrom;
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

/** Whether the named session runs: false once it left, null when unknown. */
async function sessionRunning(
  context: WorkContext,
  registry: Registry,
  name: string,
): Promise<boolean | null> {
  const record = sessionNamed(registry, name);
  if (record === undefined) {
    return false;
  }
  const connect = context.wakePorts?.connect;
  const running = await runningSessions(
    {
      env: context.env,
      layout: context.layout,
      ...(connect === undefined ? {} : { ports: { connect } }),
    },
    [record],
  );
  return running.get(name) ?? null;
}

/** The item's branch, named after its ID in the app's checkout, and that branch's worktree. */
function checkoutOf(
  context: WorkContext,
  at: { readonly app: App; readonly ref: WorkRef },
): {
  readonly branch: string | null;
  readonly worktree: { readonly path: string; readonly dirty: boolean } | null;
} {
  const { checkout } = at.app;
  const head = `refs/heads/${at.ref.id}`;
  if (checkout === null) {
    return { branch: null, worktree: null };
  }
  try {
    context.git(checkout, ["rev-parse", "--verify", "--quiet", head]);
  } catch {
    return { branch: null, worktree: null };
  }
  const path = context
    .git(checkout, ["worktree", "list", "--porcelain"])
    .split("\n\n")
    .map((entry) => entry.split("\n"))
    .find((lines) => lines.includes(`branch ${head}`))?.[0]
    ?.slice("worktree ".length);
  return {
    branch: at.ref.id,
    worktree:
      path === undefined
        ? null
        : { dirty: context.git(path, ["status", "--porcelain"]).trim() !== "", path },
  };
}

/** What `work take` and `work show` add: the assignment, the branch and the worktree. */
async function placement(
  context: WorkContext,
  at: { readonly app: App; readonly ref: WorkRef; readonly registry: Registry },
  record: WorkRecord | null,
) {
  const holder = record?.assignee ?? null;
  return {
    assignee:
      holder === null
        ? null
        : { ...holder, running: await sessionRunning(context, at.registry, holder.session) },
    previous: record?.previous ?? [],
    ...checkoutOf(context, at),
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
    ...(context.entry === undefined ? {} : { entry: context.entry }),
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

/** The session a take assigns the item to: `--session NAME` from the root, else the caller. */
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
      throw new StoreError("session-required");
    }
    const { session } = actor as SessionActor;
    return { actor, session: sessionNamed(at.registry, session)! };
  }
  const actor = identifyCaller(at.registry, context.env, context.layout);
  rootCaller(context.layout, actor);
  const session = sessionNamed(at.registry, name);
  if (session === undefined) {
    throw new ReasonedStoreError("session-unknown", reasonLine(name));
  }
  if (session.crew !== at.owner) {
    throw new StoreError("not-owner");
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
    parent = resolveItem(context.git, context.apps, context.cwd, input.parent, "invalid-parent");
    if (readMainWorkFile(context.git, parent.app, parent.id) === null) {
      throw new StoreError("parent-missing");
    }
  }
  const holder = withStore(context, (store) => readWorkRecord(store, at.ref)?.assignee, true);
  if (holder != null && holder.session !== session.name && input.reassign !== true) {
    const running = await sessionRunning(context, at.registry, holder.session);
    if (running !== false) {
      throw new ReasonedStoreError(
        running === null ? "work-assignee-unknown" : "work-taken",
        reasonLine(holder.session),
      );
    }
  }
  const written = withWorkWrite(context, at, (store, at) => {
    requireUnheld(context, store, at);
    requireAnsweredDependencies(store, at);
    return takeWork(store, actor, {
      holder: holder?.session ?? null,
      owner: at.owner,
      parent: parent === null ? null : { id: parent.id, repository: parent.app.id },
      ref: at.ref,
      session,
    });
  });
  const placed = await placement(context, at, written.record);
  const checkout = at.app.checkout!;
  const next =
    placed.worktree !== null
      ? `work review ${itemName(at)}`
      : placed.branch === null
        ? `git -C ${checkout} worktree add -b ${at.ref.id} .worktrees/${at.ref.id} ${at.app.branch}`
        : `git -C ${checkout} worktree add .worktrees/${at.ref.id} ${at.ref.id}`;
  return { ...output(at, written, next), ...placed };
}

/** `work drop`: the item's assignee gives it up. Only it or the operator may. */
export function workDrop(context: WorkContext, item: ItemRef): WorkOutput {
  const at = target(context, item);
  const actor = callerFor(context, at);
  return withWorkWrite(context, at, (store, at) => {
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
      : registeredCrew(context.layout, input.owner, "owner-unregistered");
  return withWorkWrite(context, at, (store, at) => {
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
}

export function workUnblock(context: WorkContext, item: ItemRef): WorkOutput {
  const at = target(context, item);
  const actor = callerFor(context, at);
  return withWorkWrite(context, at, (store, at) =>
    output(at, unblockWork(store, actor, { ref: at.ref }), `work review ${itemName(at)}`),
  );
}

/**
 * The checkout an item's AI review reads: the caller's Git worktree, which must belong to the
 * checkout holding the item's app.
 */
function reviewCheckout(context: WorkContext, item: ItemRef): string {
  const { app } = item;
  let top: string;
  let checkout: string;
  try {
    top = realpathSync(context.git(context.cwd, ["rev-parse", "--show-toplevel"]).trim());
    checkout = realpathSync(repositoryRoot(context.git, context.cwd));
  } catch {
    throw new StoreError("work-checkout-unavailable");
  }
  if (checkout !== app.checkout) {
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
          `.worktrees/${item.id} on branch ${item.id}; found ${top} on ${branch}`,
      ),
    );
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
    effectiveHarness: () => crewLead(at.registry, at.owner)?.harness,
    layout: context.layout,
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
  return reviewInput(context, target(context, item), reviewCheckout(context, item));
}

export function workReady(
  context: WorkContext,
  item: ItemRef,
  input: { readonly summary?: string; readonly evidence?: readonly string[] } = {},
): WorkOutput {
  const at = target(context, item);
  const actor = callerFor(context, at);
  const root = reviewCheckout(context, item);
  return withWorkWrite(context, at, (store, at) => {
    requireAnsweredDependencies(store, at);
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
    return workActionNotice(store, at, actor, written, "ready", owner, next);
  });
}

/**
 * The released commit of a done item: the newest commit on the default branch that set its work
 * file's status to `done`. With a remote, the remote-tracking branch must contain it.
 */
function releasedCommit(context: WorkContext, at: Target): string {
  const checkout = at.app.checkout!;
  const branch = defaultBranchRef(at.app);
  let sha: string;
  try {
    sha = context.git(checkout, [
      "log",
      "-1",
      "--format=%H",
      "-G",
      "^status: *done",
      branch,
      "--",
      at.file.path,
    ]);
  } catch (error) {
    throw appGitFailed(error);
  }
  sha = sha.trim();
  if (sha === "") {
    throw new ReasonedStoreError(
      "work-merge-unobserved",
      "commit status: done in the work file on the default branch",
    );
  }
  if (at.app.remote !== null) {
    try {
      context.git(checkout, [
        "merge-base",
        "--is-ancestor",
        sha,
        `refs/remotes/${at.app.remote}/${at.app.branch}`,
      ]);
    } catch {
      throw new ReasonedStoreError("work-not-pushed", "push the default branch, then retry");
    }
  }
  return sha;
}

/** CI runs on the released commit that failed or still run: problems a later `work close` may clear. */
interface UnverifiedOutput {
  readonly schema: 1;
  readonly app: string;
  readonly id: string;
  readonly owner: string;
  readonly workFile: { readonly path: string; readonly status: string | null };
  readonly ci: ForgeCi;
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
  const released = status === "done" ? releasedCommit(context, at) : null;
  if (released !== null) {
    const reading = await ci(released);
    if (reading !== undefined && reading.state !== "passed") {
      return {
        app: at.app.id,
        ci: reading,
        id: at.ref.id,
        next: `work close ${itemName(at)}`,
        owner: at.owner,
        schema: 1,
        workFile: { path: at.file.path, status: at.file.status },
      };
    }
  }
  return withWorkWrite(context, at, (store, at) => {
    if (status !== "cancelled") {
      requireAnsweredDependencies(store, at);
    }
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
  readonly holds: readonly CoveringHold[];
  readonly pendingQuestions?: readonly string[];
}

/** A store record whose work file is missing, as `status` lists it; else `work-file-missing`. */
function showRecord(context: WorkContext, item: ItemRef, missing: StoreError) {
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
      const shown: ShowOutput = {
        app: item.app.id,
        holds,
        id: ref.id,
        owner: record.owner,
        ...(pendingQuestions.length === 0 ? {} : { pendingQuestions }),
        record: recordView(record),
        schema: 1 as const,
        workFile: null,
      };
      return { record, ref, shown };
    },
    true,
  );
}

/** `work show`: the item's work file and store record, its assignment, branch and worktree. */
export async function workShow(context: WorkContext, item: ItemRef) {
  let at: Target;
  try {
    at = target(context, item);
  } catch (error) {
    if (error instanceof StoreError && error.code === "work-file-missing") {
      const { record, ref, shown } = showRecord(context, item, error);
      return {
        ...shown,
        ...(await placement(context, { app: item.app, ref, registry: registry(context) }, record)),
      };
    }
    throw error;
  }
  const { record, shown } = withStore(
    context,
    (store) => {
      const pendingQuestions = pendingWorkQuestions(store, at);
      const holds = workHolds(context, store, at);
      const record = readWorkRecord(store, at.ref);
      const shown: ShowOutput = {
        app: at.app.id,
        holds,
        id: at.ref.id,
        owner: at.owner,
        ...(pendingQuestions.length === 0 ? {} : { pendingQuestions }),
        record: record === null ? null : recordView(record),
        schema: 1 as const,
        workFile: { path: at.file.path, status: at.file.status, title: at.file.title },
      };
      return { record, shown };
    },
    true,
  );
  return { ...shown, ...(await placement(context, at, record)) };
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
    true,
  );
}
