// Work-file items: the work file on the project's local default branch (`main` unless configured)
// names the owner role and status, and the store records live progress and the session each item
// is assigned to. Each write is the caller's: a session of the item's owner role, or from a plain
// shell the operator.
import { join } from "node:path";

import type { ForgeCi, PullRequest } from "../adapters/forge/index.ts";
import { isOneOff, isTaskName, itemOf, roleOf, sessionNamer } from "../core/address.ts";
import { command, shellWord } from "../core/cli/command.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { readUserConfig } from "../core/configuration/userConfig.ts";
import type { GitRunner } from "../core/git.ts";
import { MAX_REASON } from "../core/limits.ts";
import type { Harness, Registry } from "../registry/schema.ts";
import { leadAt, sessionNamed, sessionOnHarness } from "../registry/sessions.ts";
import { oneSession, registeredRecipient } from "../store/addresses.ts";
import { openStore, registry, withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { wakeForItem, wakeOneOff, wakeOwner } from "../store/messages/service.ts";
import { sendWorkAction, sendWorkClosed, sendWorkStart } from "../store/messages/workActions.ts";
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
import { OPEN_STATUSES, type PlanState, planState } from "../workfiles/files.ts";
import { workOwner } from "../workfiles/owner.ts";
import {
  committedCovers,
  type CommittedWorkFile,
  doneCommit,
  indexInvalid,
  isOpen,
  mainSuccessors,
  requirePushed,
} from "./committed.ts";
import type { WorkContext } from "./context.ts";
import { failureReason } from "./failure.ts";
import { readWorkFile } from "./itemFiles.ts";
import { type Pulled, pullJournal } from "./journalSync.ts";
import { needs, planOf } from "./needs.ts";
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
import {
  branchDeletion,
  landing,
  newerRemote,
  openingSteps,
  pullRequestRepository,
  type PullRequestSteps,
  pullRequestSteps,
  requireMerged,
  unmergedReason,
} from "./pullRequest.ts";
import { REVIEW_NEEDS, reviewRequest, type ReviewState, reviewState } from "./review.ts";
import { reviewerOf, runReviewer } from "./reviewer.ts";
import { itemWorktree, listedWorktree, removalCommand } from "./worktree.ts";

/** That another of `projects` than `project` has the item `id`, one that `fits`, and what to give then, or null. */
function inOther(
  git: GitRunner,
  projects: readonly Project[],
  project: Project,
  id: string,
  fits: (file: CommittedWorkFile) => boolean = () => true,
): string | null {
  const other = projects.find((each) => {
    try {
      const file = each === project ? null : readWorkFile(git, each, id);
      return file !== null && fits(file);
    } catch {
      // A project that cannot be read has nothing to suggest.
      return false;
    }
  });
  return other === undefined
    ? null
    : `project ${project.id} has no item ${id}; for that of project ${other.id} give ${other.id}:${id}`;
}

/** The role that owns an open work item; a missing or closed item is `work-not-open`. */
export function openWorkTarget(
  git: GitRunner,
  layout: Layout,
  ref: WorkRef,
): { owner: string; ref: WorkRef } {
  const projects = listProjects(git, layout);
  const project = projectNamed(projects, ref.repository);
  projectCheckout(project);
  const file = readWorkFile(git, project, ref.id);
  if (file === null) {
    const other = inOther(git, projects, project, ref.id, ({ status }) => isOpen(status));
    throw other === null
      ? new StoreError("work-not-open")
      : new ReasonedStoreError("work-not-open", other);
  }
  if (!isOpen(file.status)) {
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
  readonly file: CommittedWorkFile;
  readonly ref: WorkRef;
  readonly owner: string;
}

/**
 * `work-file-missing`: the item has no work file that `readWorkFile` finds. A file that is only in a
 * working tree, or on a branch without asking for a pull request, does not count. The reason says when
 * the summaries on that branch cover the item.
 */
function workFileMissing(
  { git, projects }: WorkContext,
  project: Project,
  id: string,
): ReasonedStoreError {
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
        : (inOther(git, projects, project, id) ??
            `${workFilePath(project, id)} is not committed on branch ${project.branch} of project ${project.id}; ` +
              "a work file counts once it is committed there"),
    ),
  );
}

function target(context: WorkContext, item: ItemRef): Target {
  const registered = registry(context);
  projectCheckout(item.project);
  const ref = checkRef({ id: item.id, repository: item.project.id });
  const file = readWorkFile(context.git, item.project, item.id);
  if (file === null) {
    throw workFileMissing(context, item.project, item.id);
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

/** Whether the caller is a session of the role that owns the item, or the one-off session of the item. */
const worksFor = (at: Target, { address }: Actor): boolean =>
  address === at.owner ||
  (address !== null && itemOf(address) === itemName(at) && roleOf(address) === at.owner);

/** The caller, who must be the item's owner unless the caller is the operator. */
function callerFor(context: WorkContext, at: Target): Actor {
  const caller = identifyCaller(at.registry, context.env);
  if (!isOperator(caller) && !worksFor(at, caller)) {
    if (isOneOff(caller.address!)) {
      throw new ReasonedStoreError(
        "owner-mismatch",
        "a one-off session works on no item but the one it was started for",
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
  readonly workFile: Pick<CommittedWorkFile, "branch" | "path" | "status">;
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

/** What outputs say of a work file: where it counts, and its status there. */
const shownFile = ({ branch, path, status }: CommittedWorkFile) => ({ branch, path, status });

function output(at: Target, written: WorkWrite, next: string | null = null): WorkOutput {
  return {
    duplicate: written.duplicate,
    id: at.ref.id,
    next,
    owner: at.owner,
    project: at.project.id,
    record: recordView(written.record),
    schema: 2,
    workFile: shownFile(at.file),
  };
}

/** The item as its review reads it. */
const reviewItem = ({ file, project, ref }: Pick<Target, "file" | "project" | "ref">) => ({
  file,
  id: ref.id,
  project,
});

/** The state of the review that the item needs; null for an item that needs none. */
const reviewOf = (context: WorkContext, at: Target, record: WorkRecord | null) =>
  reviewState(context, reviewItem(at), record)?.state ?? null;

/** What the one who takes an item learns of the review that it needs; null when nothing is left to do. */
export const reviewNeed = (review: ReviewState | null): string | null =>
  review === null || review === "passed"
    ? null
    : review === "changes-required"
      ? "Its last review requires changes, and it needs a pass before you close it"
      : "It needs a review before you close it";

/** Whether the item has to get its plan written or approved before it is built. */
const planWaits = ({ layout }: WorkContext, at: Target, record: WorkRecord | null): boolean =>
  !["approved", null].includes(planOf(layout, at, record));

/** Where the plan of item `id` is written: on its own branch when it needs a pull request. */
export const planFile = (
  { branch, path }: Pick<CommittedWorkFile, "branch" | "path">,
  id: string,
  pr: boolean,
) => ({ branch: pr ? id : branch, path });

/** The command that asks the user to approve the plan of `item`. */
const planQuestion = (item: string): string =>
  `question open --work ${item} --text 'Approve the plan of ${item}?'`;

/**
 * What the agent does before it builds `item`, whose plan is in `file`; nothing when no plan is needed or it
 * is approved. `next` is the command of `work take`: the one that makes or updates the worktree comes first.
 * `kit` turns a command of the kit into one that the agent can run as it stands.
 */
export function planSteps(
  plan: PlanState | null,
  item: string,
  { branch, path }: Pick<CommittedWorkFile, "branch" | "path">,
  next: string,
  kit: (args: string) => string = (args) => args,
): string[] {
  if (plan === null || plan === "approved") {
    return [];
  }
  return [
    ...(next === planQuestion(item) ? [] : [`Run \`${next}\`.`]),
    ...(plan === "missing"
      ? [
          "Write the approach, what will change, the rejected alternatives and the risks in the section " +
            `\`## Plan\` of ${path}, after Scope. Commit only that file, on branch ${branch}.`,
        ]
      : []),
    `${plan === "missing" ? "Run" : "Unless you asked already, run"} \`${kit(planQuestion(item))}\`. ` +
      "Ask the user and wait for the answer. " +
      "If they want changes, change the plan and ask again.",
    `Once they approve it, set \`plan: approved (user, YYYY-MM-DD)\` in the front matter of ${path}, ` +
      `commit that on branch ${branch} and run \`${kit(`work take ${item}`)}\` again, which prints the next command.`,
  ];
}

/** Refuse an item whose plan is not approved on the branch where its work file counts. */
function requirePlan(context: WorkContext, at: Target, record: WorkRecord | null): void {
  if (!planWaits(context, at, record)) {
    return;
  }
  const { branch } = planFile(at.file, at.ref.id, needs(context.layout, at, record, "pr"));
  const first = planState(at.file) === "missing" ? "write the plan, " : "";
  throw new ReasonedStoreError(
    "work-plan-unapproved",
    reasonLine(
      `${first}ask the user with question open --work ${itemName(at)} --text TEXT, then set ` +
        `plan: approved (user, YYYY-MM-DD) in ${at.file.path} on branch ${branch}`,
    ),
  );
}

/** The commands for the pull request that the item needs; null for an item that needs none. */
const prOf = (context: WorkContext, at: Target, record: WorkRecord | null) =>
  pullRequestSteps(context, reviewItem(at), record);

/**
 * The command after the work on an item: the review that it needs, else its close. For one whose pull
 * request cannot be open yet it is the take, which prints how to open it.
 */
function afterWork(context: WorkContext, at: Target, record: WorkRecord): string {
  const pr = prOf(context, at, record);
  if (
    pr !== null &&
    (pr.open.length !== 1 || newerRemote(context.git, at.project, at.ref.id) !== null)
  ) {
    return `work take ${itemName(at)}`;
  }
  const waits = !["passed", null].includes(reviewOf(context, at, record));
  return `work ${waits ? "review" : "close"} ${itemName(at)}`;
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
  // The session can have a newer conversation than the one that took the item.
  const now =
    holder !== null && record?.finishedAt === null
      ? sessionNamed(at.registry, holder.session)
      : undefined;
  return {
    assignee:
      holder === null
        ? null
        : {
            ...holder,
            conversation: now?.conversation ?? holder.conversation,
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

/** Refuse a take of an item that is not open, or that no pull request can bring to the default branch. */
function requireTakeable({ git, layout }: WorkContext, at: Target): void {
  requireStatus(at, OPEN_STATUSES, "work-not-open");
  if (needs(layout, at, null, "pr")) {
    pullRequestRepository(git, at.project);
  }
}

/**
 * The session a take assigns the item to: the caller. For the operator, and with `harness` also for
 * a session of the coordinator or of the owner role, a session at `address`, by default the owner
 * role; see `oneSession`.
 */
function taker(
  context: WorkContext,
  at: Target,
  harness: Harness | undefined,
  address = at.owner,
): {
  readonly actor: Actor;
  readonly session: Taker;
} {
  const actor = identifyCaller(at.registry, context.env);
  if (harness === undefined && !isOperator(actor)) {
    const { session } = callerFor(context, at) as SessionActor;
    return { actor, session: sessionNamed(at.registry, session)! };
  }
  authorizeGiver(context, at, actor);
  return { actor, session: oneSession(at.registry, address, harness) };
}

/** Refuse a caller that may not give the item to another session. */
function authorizeGiver(context: WorkContext, at: Target, actor: Actor): void {
  if (!worksFor(at, actor)) {
    rootCaller(context.layout, actor);
  }
}

/**
 * Refuse to take the item from `holder` for the session `taker`, undefined for one to come, while
 * the holder may run. The holder may give its own item away.
 */
async function refuseHeld(
  context: WorkContext,
  at: Target,
  actor: Actor,
  holder: string | undefined,
  taker: string | undefined,
): Promise<void> {
  if (
    holder === undefined ||
    holder === taker ||
    (!isOperator(actor) && holder === (actor as SessionActor).session)
  ) {
    return;
  }
  const running = await sessionRunning(context, at.registry, holder);
  if (mayHold(running)) {
    throw new ReasonedStoreError(
      running === null ? "work-assignee-unknown" : "work-taken",
      reasonLine(
        `${sessionNamer(at.registry.sessions)(holder)} has the item and ` +
          `${running === null ? "may run" : "runs"}; ` +
          `it can run work drop ${itemName(at)}, or take the item from it with --reassign`,
      ),
    );
  }
}

/** The address of the one-off session of an item. */
const oneOffAddress = (at: Target): string => `${at.owner}/${at.ref.id}`;

/**
 * The address at which `session start --work` runs a session of `harness` for the item, or the refusal
 * of that start. `role` must own the item, and the other rules are those of `work take`.
 */
export async function workStartAddress(
  context: WorkContext,
  item: ItemRef,
  input: { readonly role: string; readonly harness: Harness; readonly reassign: boolean },
): Promise<string> {
  const at = target(context, item);
  const { harness, reassign, role } = input;
  if (role !== at.owner) {
    const right = `session start ${at.owner} --harness ${harness} --work ${itemName(at)}`;
    throw new ReasonedStoreError(
      "owner-mismatch",
      reasonLine(`${at.owner} owns ${itemName(at)}, not ${role}; run ${right}`),
    );
  }
  if (isTaskName(at.ref.id)) {
    throw new ReasonedStoreError(
      "name-reserved",
      `${at.ref.id} is the name of a one-off task, so it can be no address; use work take`,
    );
  }
  const actor = identifyCaller(at.registry, context.env);
  authorizeGiver(context, at, actor);
  requireTakeable(context, at);
  const record = await withStore(context, (store) => readWorkRecord(store, at.ref), {
    existingOnly: true,
  });
  if (record?.finishedAt != null) {
    throw new StoreError("work-finished");
  }
  const address = oneOffAddress(at);
  if (!reassign) {
    const taker = sessionOnHarness(at.registry, address, harness)?.name;
    await refuseHeld(context, at, actor, record?.assignee?.session, taker);
  }
  return address;
}

/** The body of the message `id` that gives the item to its one-off session. */
function startBody(context: WorkContext, at: Target, id: string, record: WorkRecord): string {
  const next = nextStep(context, at, record);
  const kit = (args: string) => command(context.entry, context.layout.root, args);
  const item = itemName(at);
  const review = reviewNeed(reviewOf(context, at, record));
  const pr = prOf(context, at, record);
  const file = planFile(at.file, at.ref.id, pr !== null);
  const plan = planSteps(planOf(context.layout, at, record), item, file, next, kit);
  const build = `Run \`${next.startsWith("work ") ? kit(next) : next}\`${
    next.startsWith("work ") ? " once the work is done" : ""
  }. The rules of your work name the steps that follow.`;
  const opening = openingSteps(pr, kit(`work take ${item}`));
  const before =
    pr?.open.length === 2 ? opening : [...opening, ...(plan.length > 0 ? plan : [build])];
  const steps = [
    `Run \`${kit(`msg close ${id}`)}\` now. That does not end this session.`,
    ...before,
    `Finish the item yourself, up to \`${kit(`work close ${item}`)}\`: you are its main session, ` +
      `not a worker of another one${
        pr === null
          ? ", so also bring the change to the default branch"
          : `. Before that command, ${landing(pr, at.file.path, at.ref.id)}`
      }.`,
  ];
  return [
    `You have the work item ${item}, and this session was started for it. Its work file is ` +
      `${at.file.path}.${plan.length > 0 ? " It needs an approved plan before you build it." : ""}${
        review === null ? "" : ` ${review}.`
      }`,
    "",
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    "",
    "This session and its address end once it is idle and the item is closed, dropped with " +
      `\`${kit(`work drop ${itemName(at)}`)}\` or given to another session. ` +
      "The conversation stays, in Codex and Pi Roam in the archive. " +
      "Nobody waits for a message with the result: it belongs in the work file.",
    "",
  ].join("\n");
}

/**
 * The command that makes the item's worktree, and for one that needs a pull request brings its branch up to
 * a newer remote one; null when there is nothing to do.
 */
function worktreeStep(
  { git }: WorkContext,
  at: Target,
  pr: PullRequestSteps | null,
): string | null {
  const { id } = at.ref;
  const checkout = at.project.checkout!;
  const { branch, worktree } = itemWorktree(git, at.project, id);
  const steps = [];
  if (worktree === null) {
    const add = `git -C ${shellWord(checkout)} worktree`;
    // Git refuses to add a worktree for a branch while it lists one whose folder is gone.
    if (branch !== null && listedWorktree(git, checkout, id) !== undefined) {
      steps.push(`${add} prune`);
    }
    // For a branch of the remote alone, Git makes the local one that follows it.
    steps.push(
      branch === null && pr?.open.length !== 1
        ? `${add} add -b ${id} .worktrees/${id} ${shellWord(at.project.branch)}`
        : `${add} add .worktrees/${id} ${id}`,
    );
  }
  const newer = pr === null ? null : newerRemote(git, at.project, id);
  if (newer !== null) {
    const path = worktree?.path ?? join(checkout, ".worktrees", id);
    steps.push(`git -C ${shellWord(path)} merge --ff-only ${shellWord(newer)}`);
  }
  return steps.length === 0 ? null : steps.join(" && ");
}

/**
 * The command after a take: the push that the item's pull request needs first, the question about a plan
 * that is not approved, the item's worktree, or with one what follows the work. The plan of an item that
 * needs a pull request is written in its worktree, which so comes before the question.
 */
function nextStep(context: WorkContext, at: Target, record: WorkRecord): string {
  const pr = prOf(context, at, record);
  if (pr?.open.length === 2) {
    return pr.open[0]!;
  }
  const question = planWaits(context, at, record) ? planQuestion(itemName(at)) : null;
  if (pr === null && question !== null) {
    return question;
  }
  return worktreeStep(context, at, pr) ?? question ?? afterWork(context, at, record);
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
  input: Omit<TakeInput, "oneOff"> = {},
) {
  const { at, notice, pulled, self, warnings, written } = await recordTake(context, item, input);
  const placed = await placement(context, at, written.record, self);
  const next = nextStep(context, at, written.record);
  const result = await wakeWorkNotice(context, { ...output(at, written, next), ...notice });
  await wakeForItem(context, itemName(at));
  const plan = planOf(context.layout, at, written.record);
  const review = reviewOf(context, at, written.record);
  const pr = prOf(context, at, written.record);
  return { ...result, ...placed, plan, pr, [pulledJournal]: pulled, review, warnings };
}

/**
 * `session start --work`: assign the item to its one-off session on `harness` by the rules of `workTake`,
 * after the journal that the caller `pulled`, with the message that tells the session. Both are stored
 * once this returns; `wake` then wakes the session for the message `id`, and returns why it may not see that,
 * or null.
 */
export async function workStart(
  context: WorkContext,
  item: ItemRef,
  input: Required<Pick<TakeInput, "harness" | "reassign">> & { readonly pulled: Pulled | null },
) {
  const { harness, pulled, reassign } = input;
  const taken = await recordTake(context, item, { harness, oneOff: { pulled }, reassign });
  const { id, recipient: address, session } = taken.notice.notice!;
  return {
    id,
    wake: () => wakeOneOff(context, { address, session }),
    warnings: taken.warnings,
  };
}

interface TakeInput {
  readonly parent?: string;
  readonly harness?: Harness;
  readonly reassign?: boolean;
  /** The one-off session of the item takes it, after the journal that its start pulled. */
  readonly oneOff?: { readonly pulled: Pulled | null };
}

/** The checks and the record of a take, with the message to the session that gets the item from another. */
async function recordTake(context: WorkContext, item: ItemRef, input: TakeInput) {
  const at = target(context, item);
  const { oneOff } = input;
  const address = oneOff === undefined ? at.owner : oneOffAddress(at);
  const { actor, session } = taker(context, at, input.harness, address);
  requireTakeable(context, at);
  let parent: { id: string; project: Project } | null = null;
  if (input.parent !== undefined) {
    parent = resolveItem(context.git, context.projects, context.cwd, input.parent);
    if (readWorkFile(context.git, parent.project, parent.id) === null) {
      throw new StoreError("parent-missing");
    }
  }
  const self = isOperator(actor) ? null : (actor as SessionActor).session;
  const holder = await withStore(context, (store) => readWorkRecord(store, at.ref)?.assignee, {
    existingOnly: true,
  });
  if (input.reassign !== true) {
    await refuseHeld(context, at, actor, holder?.session, session.name);
  }
  const pulled = oneOff === undefined ? await pullJournal(context, at.project) : oneOff.pulled;
  const author = authorAt(context, at);
  const recorded = withWorkWrite(context, (store) => {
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
      oneOff !== undefined
        ? sendWorkStart(store, actor, taken.record, { ...session, address }, (message) =>
            startBody(context, at, message, taken.record),
          )
        : taken.duplicate || session.name === self
          ? null
          : sendWorkAction(store, actor, at.ref, "taken", at.owner, session.name);
    return {
      notice: id === null ? {} : { notice: { id, recipient: address, session: session.name } },
      warnings,
      written: taken,
    };
  });
  return { ...recorded, at, pulled, self };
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
export async function workDrop(context: WorkContext, item: ItemRef): Promise<WorkOutput> {
  const at = target(context, item);
  const actor = callerFor(context, at);
  const dropped = withWorkWrite(context, (store) => {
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
  await wakeForItem(context, itemName(at));
  return dropped;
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

export function workUnblock(context: WorkContext, item: ItemRef) {
  const at = target(context, item);
  const actor = callerFor(context, at);
  const author = authorAt(context, at);
  return withWorkWrite(context, (store) => {
    const written = unblockWork(store, actor, { author, ref: at.ref });
    const next =
      written.record.startedAt === null || planWaits(context, at, written.record)
        ? `work take ${itemName(at)}`
        : afterWork(context, at, written.record);
    return { ...output(at, written, next), pr: prOf(context, at, written.record) };
  });
}

interface ReviewOutput extends Pick<WorkReview, "base" | "findings" | "head" | "verdict"> {
  readonly schema: 1;
  readonly project: string;
  readonly id: string;
  readonly next: string;
  /** The commands for the pull request that the item needs, or null. */
  readonly pr: PullRequestSteps | null;
  readonly workFile: WorkOutput["workFile"];
}

/**
 * `work review`: a fresh reviewer of the harness that the project's or the user's `review` names judges
 * the item's change, and the store records what it said, also for an item that needs no review. Nothing is
 * recorded of a run that fails.
 */
export async function workReview(
  context: WorkContext,
  item: ItemRef,
  limits?: { readonly grace: number; readonly timeout: number },
): Promise<ReviewOutput> {
  const at = target(context, item);
  const actor = callerFor(context, at);
  const user = readUserConfig();
  const reviewer = reviewerOf(user, context.layout, at.project.id);
  requireStatus(at, [...OPEN_STATUSES, "done"], "work-not-open");
  const record = await withStore(context, (store) => readWorkRecord(store, at.ref), {
    existingOnly: true,
  });
  if (record?.finishedAt != null) {
    throw new StoreError("work-finished");
  }
  requirePlan(context, at, record);
  const newer = needs(context.layout, at, record, "pr")
    ? newerRemote(context.git, at.project, at.ref.id)
    : null;
  if (newer !== null) {
    throw new ReasonedStoreError(
      "review-branch-behind",
      reasonLine(
        `${newer} has commits that branch ${at.ref.id} here lacks; run work take ${itemName(at)}`,
      ),
    );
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
    pr: prOf(context, at, record),
    project: at.project.id,
    schema: 1,
    workFile: shownFile(at.file),
  };
}

/**
 * Refuse a done item with `review-required` that needs a review unless a passing one covers its release, and return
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
    workText(unreviewed, MAX_REASON, "reason-invalid");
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
  let file: CommittedWorkFile | null;
  try {
    project = projectNamed(context.projects, parent.repository);
    file = project.reason === null ? readWorkFile(context.git, project, parent.id) : null;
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
 * without a forge. An item that needs a review also needs its pass; see `requireReview`.
 * The finish records the released commit, and is refused when the work file has another status, need or `done`
 * commit after the wait, or the review no longer covers it.
 * An item that needs a pull request also needs a merged one that brought its `done`, which GitHub says.
 * A done item whose plan is not approved is `work-plan-unapproved`. A superseded item needs a successor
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
      needs(context.layout, at, null, "pr")
        ? await unmergedReason(context, reviewItem(at))
        : "set status done, cancelled or superseded in the work file on the default branch",
    );
  }
  const status = at.file.status as FinishStatus;
  const successors =
    status === "superseded" ? mainSuccessors(context.git, at.project, at.ref.id) : [];
  if (status === "superseded" && successors.length === 0) {
    throw new StoreError("successor-missing");
  }
  const done = status === "done" ? doneCommit(context.git, at.project, at.file.path) : null;
  const review = (store: Store) => {
    requirePlan(context, at, readWorkRecord(store, at.ref));
    return requireReview(context, at, actor, unreviewed, store);
  };
  const { asksPr, commit, reason } = await withStore(
    context,
    (store) => ({
      ...review(store),
      asksPr: needs(context.layout, at, readWorkRecord(store, at.ref), "pr"),
    }),
    { existingOnly: true },
  );
  const released = commit ?? done;
  let pull: PullRequest | null = null;
  if (released !== null && done !== null) {
    if (asksPr) {
      requirePushed(
        context.git,
        at.project,
        released,
        `this item reaches ${at.project.branch} only through a pull request of branch ${at.ref.id}`,
      );
      // What the review covers can have come later, as by a second pull request.
      pull = await requireMerged(context, reviewItem(at), [done, released]);
    } else {
      requirePushed(context.git, at.project, released);
    }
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
        workFile: shownFile(at.file),
      };
    }
  }
  const deletion = branchDeletion(context.git, reviewItem(at), pull);
  const next =
    deletion === null ? null : removalCommand(context.git, at.project, at.ref.id, deletion);
  const author = authorAt(context, at);
  const closed = withWorkWrite(context, (store) => {
    // A review or a commit may have come in during the CI wait.
    const file = readWorkFile(context.git, at.project, at.ref.id);
    if (
      file?.status !== status ||
      planOf(context.layout, { ...at, file }, null) !== planOf(context.layout, at, null) ||
      needs(context.layout, { ...at, file }, null, "review") !==
        needs(context.layout, at, null, "review") ||
      needs(context.layout, { ...at, file }, null, "pr") !==
        needs(context.layout, at, null, "pr") ||
      (done !== null && doneCommit(context.git, at.project, at.file.path) !== done)
    ) {
      throw new ReasonedStoreError(
        "work-local-changed",
        "the work file on the default branch changed during the close; run it again",
      );
    }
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
  await wakeForItem(context, itemName(at));
  return wakeWorkNotice(context, closed);
}

interface ShowOutput {
  readonly schema: 2;
  readonly project: string;
  readonly id: string;
  /** Null for a store record without a work file that records no owner. */
  readonly owner: string | null;
  /** Null for a store record without a work file. */
  readonly workFile: Pick<CommittedWorkFile, "branch" | "path" | "status" | "title"> | null;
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
        workFile: at === undefined ? null : { ...shownFile(at.file), title: at.file.title },
      };
      return { record, shown };
    },
    { existingOnly: true },
  );
  const placed = at ?? { project: item.project, ref, registry: registry(context) };
  return {
    ...shown,
    ...(await placement(context, placed, record)),
    plan: at === undefined ? null : planOf(context.layout, at, record),
    pr: at === undefined ? null : prOf(context, at, record),
    review: at === undefined ? null : reviewOf(context, at, record),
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
