// Items proposed in the store with `work propose`. The owner performs external actions explicitly,
// using the item's recorded candidate and review policy as the merge fence. Git operations run in
// the checkout holding the item's app. A proposal without a recorded candidate whose work file is
// on the app's default branch is a work-file item: the file is authoritative and the proposal
// record is history.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { createForge, ForgeError } from "../adapters/forge/index.ts";
import { type Layout, rootApp } from "../core/configuration/layout.ts";
import { writeDurable } from "../core/files/durable.ts";
import { LockBusy, withLock } from "../core/files/lock.ts";
import { type GitRunner, systemGit } from "../core/git.ts";
import { WORK_ID } from "../core/ids.ts";
import { resolveHarness } from "../registry/resolve.ts";
import type { Registry } from "../registry/schema.ts";
import { registry, withStore } from "../store/context.ts";
import type { Store } from "../store/db.ts";
import { holdGuard } from "../store/decisions/questions.ts";
import { closeProjectTask, replaceProjectDependency } from "../store/projects/dependencies.ts";
import {
  type DependencyLookup,
  isClosedProjectTask,
  landProjectTask,
  linkProjectReview,
  listProjectTasks,
  mergeProjectTask,
  type ProjectTask,
  type ProjectTaskActor,
  proposeProjectTask,
  readProjectTask,
  readyProjectTask,
  startProjectTask,
} from "../store/projects/tasks.ts";
import { identifyCaller, isOperator } from "../store/sessions/identity.ts";
import { ensure, ReasonedStoreError, StoreError } from "../store/types.ts";
import { legacyProposalApp } from "../store/upgrade.ts";
import { readWorkRecord } from "../store/work-records/work.ts";
import { aiReviewOverride, requireAiReview, runAiReview } from "./aiReview.ts";
import {
  type App,
  appCheckout,
  appNamed,
  appRemote,
  type ItemRef,
  resolveItem,
  workFilePath,
} from "./apps.ts";
import type { WorkContext } from "./context.ts";
import { errorText, failureReason } from "./failure.ts";
import { type RemoteForge, remoteForge } from "./forgeRemote.ts";
import {
  type FencedItem,
  readMainWorkFile,
  requireAnsweredDependencies,
  requireUnheld,
} from "./live.ts";
import { projectBase, projectCandidate, projectLanding } from "./projectGit.ts";
import { checkSharedCandidate } from "./sync.ts";
import { addIndexRow, checkTaskFile, ensureDirectory, taskDesign, taskFile } from "./taskFile.ts";

type Candidate = NonNullable<ProjectTask["candidate"]>;

/** The checkout an app's items land in, its remote and its default branch. */
interface Target {
  readonly app: App;
  readonly checkout: string;
  readonly branch: string;
  /** The checkout's only remote, or null without one; fetch, push and the forge need it. */
  readonly remote: string | null;
}

/** The remote-tracking ref of the default branch; a checkout without a remote is `remote-missing`. */
function trackingRef(target: Target): string {
  return `refs/remotes/${appRemote(target.app)}/${target.branch}`;
}

function targetOf(app: App): Target {
  const checkout = appCheckout(app);
  const { branch } = app;
  // Several remotes are refused here; without one, only the steps that need it refuse.
  const remote = app.remotes.length === 0 ? null : appRemote(app);
  return { app, branch, checkout, remote };
}

/** The app a store-proposed item belongs to: its recorded app, else the legacy binding. */
function taskApp(
  context: Pick<WorkContext, "layout">,
  store: Pick<Store, "eventByKey">,
  task: ProjectTask,
): string | null {
  return task.app ?? legacyProposalApp(store, rootApp(context.layout));
}

/** The store's proposal record for `item`, or null when the store has none for its app. */
export function storedTask(
  context: Pick<WorkContext, "layout">,
  store: Pick<Store, "eventByKey" | "index">,
  item: ItemRef,
): ProjectTask | null {
  const task = readProjectTask(store.index, item.id);
  return task !== null && taskApp(context, store, task) === item.app.id ? task : null;
}

/** Whether the app's default branch has a valid work file with the item's ID. */
export function fileOnMain(context: Pick<WorkContext, "git">, item: ItemRef): boolean {
  return readMainWorkFile(context.git, item.app, item.id) !== null;
}

/**
 * Proposal states with a recorded candidate. The candidate carries the item's work file to the
 * default branch, so the proposal keeps its kind through merge and verify.
 */
const CANDIDATE_STATES: ReadonlySet<ProjectTask["state"]> = new Set(["ready", "merged", "landed"]);

/**
 * Whether the work file on the app's default branch has replaced the proposal `task`: the file is
 * a valid work file with the item's ID and the proposal has no recorded candidate, in any other
 * state, declined and cancelled included.
 */
export function filedTask(
  context: Pick<WorkContext, "git">,
  item: ItemRef,
  task: Pick<ProjectTask, "state">,
): boolean {
  return !CANDIDATE_STATES.has(task.state) && fileOnMain(context, item);
}

/** The store-proposed item `item` names, or null when the store has none or its file replaced it. */
export function findTask(
  context: Pick<WorkContext, "git" | "layout">,
  store: Pick<Store, "eventByKey" | "index">,
  item: ItemRef,
): ProjectTask | null {
  const task = storedTask(context, store, item);
  return task !== null && !filedTask(context, item, task) ? task : null;
}

function exactTask(context: WorkContext, store: Store, item: ItemRef): ProjectTask {
  const record = findTask(context, store, item);
  ensure(record !== null, "project-task-missing");
  return record;
}

function candidateOf(record: ProjectTask): Candidate {
  ensure(record.candidate !== null && record.candidate !== undefined, "project-task-not-ready");
  return record.candidate;
}

/** The store-proposed items of every app, without those a work file on main replaced. */
export function listTasks(
  context: WorkContext,
  store: Store,
): (ProjectTask & { readonly appId: string | null })[] {
  return listProjectTasks(store.index)
    .map((task) => ({ ...task, appId: taskApp(context, store, task) }))
    .filter((task) => {
      const app = context.apps.find(({ id }) => id === task.appId);
      return app === undefined || !filedTask(context, { app, id: task.id }, task);
    });
}

function checkRole(roles: Registry, store: Store, app: App, role: string, holds = true): void {
  const binding = Object.hasOwn(roles.roles, role) ? roles.roles[role] : undefined;
  ensure(
    binding === undefined
      ? app.roles.includes(role)
      : binding.ownership === "active" &&
          binding.phase !== "held" &&
          binding.phase !== "source-held",
    "project-actor-inactive",
  );
  if (holds) {
    const harness = binding === undefined ? null : resolveHarness(roles, role);
    ensure(holdGuard(store, role, harness).status === "clear", "project-role-held");
  }
}

/**
 * Who may run a task transition. `any`: any active, unheld caller. `owner`: the item's owner or
 * the operator. `start`: as `owner`, with holds left to the start's own `work-held` check.
 * `close`: as `owner`, and the operator is not refused for the owner's state or holds.
 */
type Route = "any" | "owner" | "start" | "close";

/**
 * Run a task transition under the task lock, as the caller: the calling session's role or, from a
 * plain shell, the operator. A session caller must be active and unheld; except on `any` it must
 * be the item's owner. The owner must be active and unheld. `proposed` names the owner of a new
 * item.
 */
async function mutate<T>(
  context: WorkContext,
  item: ItemRef,
  route: Route,
  action: (store: Store, actor: ProjectTaskActor, target: Target) => T | Promise<T>,
  proposed?: string,
): Promise<T> {
  const target = targetOf(item.app);
  try {
    // Keep a task update and its external action ordered. The store itself still uses short
    // transactions. Closing the command releases the process-owned lock.
    const lock = join(context.layout.varDir, "project-tasks.lock");
    return await withLock(
      lock,
      () => {
        const roles = registry(context);
        const caller = identifyCaller(roles, context.env) as ProjectTaskActor;
        return withStore(context, async (store) => {
          const role = proposed ?? exactTask(context, store, item).owner;
          const holds = route !== "start";
          const operator = isOperator(caller);
          if (!operator) {
            checkRole(roles, store, item.app, caller.role, holds);
            ensure(route === "any" || caller.role === role, "not-owner");
          }
          if (caller.role !== role && !(operator && route === "close")) {
            checkRole(roles, store, item.app, role, holds);
          }
          return action(store, caller, target);
        });
      },
      { nonBlocking: true },
    );
  } catch (error) {
    if (error instanceof LockBusy) {
      throw new StoreError("project-operation-in-progress");
    }
    if (error instanceof ForgeError) {
      throw new StoreError(error.code);
    }
    throw error;
  }
}

function landingMode(layout: Layout): "off" | "pr" {
  return layout.config.review?.some(({ type }) => type === "pr") ? "pr" : "off";
}

/** GitHub's merge method from the PR review stage, if any. */
function mergeMethod(layout: Layout) {
  const stage = layout.config.review?.find((review) => review.type === "pr");
  return stage?.type === "pr" ? stage.mergeMethod : undefined;
}

function requiredChecks(layout: Layout): readonly string[] {
  return layout.config.requiredChecks ?? [];
}

/** The forge the policy names: read from the remote only when review or checks use it. */
function policyForge(context: WorkContext, target: Target): RemoteForge | undefined {
  if (landingMode(context.layout) !== "pr" && requiredChecks(context.layout).length === 0) {
    return undefined;
  }
  return remoteForge(context.git, target.checkout, appRemote(target.app));
}

function forge(context: WorkContext, target: Target) {
  const found = remoteForge(context.git, target.checkout, appRemote(target.app));
  const method = mergeMethod(context.layout);
  return createForge({
    ...found,
    ...(method === undefined ? {} : { mergeMethod: method }),
    requiredChecks: requiredChecks(context.layout),
  });
}

function git(context: WorkContext, target: Target, args: readonly string[], failure: string) {
  try {
    const run =
      args[0] === "fetch" || args[0] === "push"
        ? systemGit(context.env, undefined, 30_000)
        : context.git;
    return run(target.checkout, args).trim();
  } catch (error) {
    throw new ReasonedStoreError(failure, failureReason(errorText(error)));
  }
}

function refresh(context: WorkContext, target: Target, branch = target.branch) {
  git(
    context,
    target,
    [
      "fetch",
      "--no-tags",
      "--",
      appRemote(target.app),
      `refs/heads/${branch}:refs/remotes/${appRemote(target.app)}/${branch}`,
    ],
    "project-fetch-failed",
  );
}

const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

function checkBranch(context: WorkContext, target: Target, branch: string): string {
  ensure(
    BRANCH.test(branch) && branch !== target.branch && branch !== "coordination-kit-work",
    "invalid-project-branch",
  );
  git(context, target, ["check-ref-format", `refs/heads/${branch}`], "invalid-project-branch");
  return branch;
}

type Review = Awaited<ReturnType<ReturnType<typeof forge>["read"]>>;

function checkReview(target: Target, candidate: Candidate, review: Review): void {
  ensure(
    review.base === target.branch &&
      review.head === candidate.branch &&
      review.headSha === candidate.headSha,
    "project-review-head-mismatch",
  );
}

function hashPolicy(fields: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function targetFields(context: WorkContext, target: Target): readonly unknown[] {
  const found = policyForge(context, target);
  return [target.remote, target.branch, found?.provider, found?.repository, found?.hostname];
}

function policySha(context: WorkContext, target: Target): string {
  return hashPolicy([
    landingMode(context.layout),
    ...targetFields(context, target),
    mergeMethod(context.layout),
    [...requiredChecks(context.layout)].sort(),
  ]);
}

function originalTarget(context: WorkContext, target: Target, candidate: Candidate): void {
  if (candidate.policySha === policySha(context, target)) {
    return;
  }
  const recorded = candidate.targetPolicySha;
  ensure(recorded !== undefined, "project-original-policy-unverified");
  ensure(recorded === hashPolicy(targetFields(context, target)), "project-merge-target-changed");
}

export async function readTask(context: WorkContext, item: ItemRef): Promise<ProjectTask> {
  return withStore(context, (store) => exactTask(context, store, item), { createMissing: false });
}

/**
 * The worker worktree a task's work file is written in: `.worktrees/<work-id>` at the checkout root,
 * on branch `<work-id>`. Work IDs carry their app's prefix, so the name needs nothing else.
 */
function taskWorktree(context: WorkContext, target: Target, id: string): string {
  const path = join(target.checkout, ".worktrees", id);
  if (!existsSync(path)) {
    let base = `refs/heads/${target.branch}`;
    if (target.remote !== null) {
      try {
        context.git(target.checkout, [
          "rev-parse",
          "--verify",
          "--quiet",
          `${trackingRef(target)}^{commit}`,
        ]);
        base = trackingRef(target);
      } catch {
        // Without the remote-tracking ref, start from the local default branch.
      }
    }
    git(
      context,
      target,
      ["worktree", "add", "--quiet", "-b", id, "--", path, base],
      "project-worktree-unavailable",
    );
  }
  const common = git(
    context,
    target,
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    "project-worktree-unavailable",
  );
  let ok: boolean;
  try {
    ok =
      context.git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim() ===
        common &&
      context.git(path, ["rev-parse", "--path-format=absolute", "--show-toplevel"]).trim() !== "";
  } catch {
    ok = false;
  }
  ensure(ok, "project-worktree-unavailable");
  return path;
}

/**
 * `work file`: print the item's work file, or with `write` create it in the item's worktree and
 * add its row to the design area's work index. `design` names the area, by default the one named
 * like the owner's role.
 */
export async function taskWorkFile(
  context: WorkContext,
  item: ItemRef,
  input: { readonly write: boolean; readonly design?: string },
): Promise<
  | string
  | { readonly path: string; readonly index: string; readonly app: string; readonly id: string }
> {
  const target = targetOf(item.app);
  const record = await readTask(context, item);
  const design = taskDesign(record, input.design);
  const content = taskFile(item.app, record, design);
  if (!input.write) {
    return content;
  }
  const appDir = join(taskWorktree(context, target, record.id), target.app.within);
  let directory = appDir;
  for (const part of ["docs", "work"]) {
    directory = join(directory, part);
    ensureDirectory(directory);
  }
  const path = join(directory, `${record.id}.md`);
  try {
    writeDurable(path, content, {
      exclusive: true,
      mode: 0o644,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new StoreError("work-file-exists");
    }
    throw error;
  }
  const index = join(appDir, addIndexRow(appDir, design, record));
  return { app: item.app.id, id: record.id, index, path };
}

/** Resolve work references as dependencies: the item's own app keeps the stored bare ID. */
function dependencyIds(context: WorkContext, app: App, values: readonly string[]): string[] {
  return values.map((value) => {
    const ref = resolveItem(
      context.git,
      context.apps,
      context.cwd,
      value,
      "invalid-project-task-dependency",
    );
    return ref.app.id === app.id ? ref.id : `${ref.app.id}:${ref.id}`;
  });
}

/**
 * A dependency, `APP:WORK_ID` or a bare ID in `owner`'s app: a store-proposed item, or a work-file
 * item's store record, which includes a proposal its work file replaced.
 */
function dependencyLookup(context: WorkContext, store: Store, owner: App): DependencyLookup {
  return (ref) => {
    const at = ref.indexOf(":");
    let app: App;
    try {
      app = at < 0 ? owner : appNamed(context.apps, ref.slice(0, at));
    } catch {
      throw new StoreError("project-task-dependency-unknown");
    }
    const id = ref.slice(at + 1);
    const task = findTask(context, store, { app, id });
    if (task !== null) {
      return task;
    }
    const record = readWorkRecord(store, { id, repository: app.id });
    if (record === null) {
      return null;
    }
    if (record.finishedAt === null) {
      return { state: "in-progress" };
    }
    return { state: record.finishedStatus === "done" ? "landed" : "cancelled" };
  };
}

export function taskPropose(
  context: WorkContext,
  item: ItemRef,
  input: {
    readonly owner: string;
    readonly title: string;
    readonly description: string;
    readonly dependsOn: readonly string[];
    readonly aiReview?: string;
  },
) {
  ensure(WORK_ID.test(item.id), "invalid-work-id");
  if (fileOnMain(context, item)) {
    throw new ReasonedStoreError("work-file-exists", "the item has a work file on main");
  }
  ensure(item.app.roles.includes(input.owner), "project-owner-unconfigured");
  const dependsOn = dependencyIds(context, item.app, input.dependsOn);
  const aiReview = aiReviewOverride(input.aiReview);
  return mutate(
    context,
    item,
    "any",
    (store, actor) => {
      for (const dependency of dependsOn.filter((id) => id.includes(":"))) {
        ensure(
          dependencyLookup(context, store, item.app)(dependency) !== null,
          "project-task-missing",
        );
      }
      return proposeProjectTask(store, actor, {
        ...(aiReview === undefined ? {} : { aiReview }),
        app: item.app.id,
        dependsOn,
        id: item.id,
        owner: input.owner,
        scope: input.description,
        title: input.title,
      });
    },
    input.owner,
  );
}

/** A store-proposed item as holds and question fences cover it. */
function fenced(item: ItemRef, record: ProjectTask): FencedItem {
  return { app: item.app, owner: record.owner, ref: { id: record.id, repository: item.app.id } };
}

/** `work start`: refused, as for a work-file item, under a covering hold or a question fence. */
export function taskStart(context: WorkContext, item: ItemRef) {
  return mutate(context, item, "start", (store, actor) => {
    const record = exactTask(context, store, item);
    if (!isClosedProjectTask(record.state)) {
      requireUnheld(context, store, fenced(item, record));
      requireAnsweredDependencies(store, fenced(item, record));
    }
    return startProjectTask(store, actor, item.id, dependencyLookup(context, store, item.app));
  });
}

export function taskCancel(context: WorkContext, item: ItemRef, reason: string) {
  return mutate(context, item, "close", async (store, actor, target) => {
    const record = exactTask(context, store, item);
    const state = record.state === "proposed" ? "declined" : "cancelled";
    if (record.state === "ready") {
      await verifyUnmerged(context, target, record, candidateOf(record));
    }
    return closeProjectTask(store, actor, record.id, { reason, state });
  });
}

export function taskReplaceDependency(
  context: WorkContext,
  item: ItemRef,
  input: { readonly dependency: string; readonly replacement: string },
) {
  const [dependency, replacement] = dependencyIds(context, item.app, [
    input.dependency,
    input.replacement,
  ]) as [string, string];
  return mutate(context, item, "close", (store, actor) =>
    replaceProjectDependency(
      store,
      actor,
      item.id,
      { dependency, replacement },
      dependencyLookup(context, store, item.app),
    ),
  );
}

function reviewSettings(context: WorkContext, target: Target, record: ProjectTask) {
  return {
    effectiveHarness: () => resolveHarness(registry(context), record.owner),
    env: context.env,
    git: context.git,
    id: record.id,
    ...(record.aiReview === undefined ? {} : { override: record.aiReview }),
    root: target.checkout,
    scope: record.scope,
    target: trackingRef(target),
  };
}

export async function taskAiReview(
  context: WorkContext,
  item: ItemRef,
  input: { readonly head: string; readonly base?: string },
) {
  const target = targetOf(item.app);
  const record = await readTask(context, item);
  const base = input.base ?? projectBase(context.git, target.checkout, trackingRef(target));
  projectCandidate(context.git, target.checkout, {
    baseSha: base,
    headSha: input.head,
    remoteRef: trackingRef(target),
  });
  return runAiReview({ ...reviewSettings(context, target, record), base, head: input.head });
}

function requireTaskReview(
  context: WorkContext,
  target: Target,
  record: ProjectTask,
  base: string,
  head: string,
): void {
  requireAiReview({
    ...reviewSettings(context, target, record),
    base,
    head,
    reviewCommand: `coordination-kit work ai-review ${target.app.id}:${record.id} --base ${base} --head ${head}`,
  });
}

function candidateWorkFile(context: WorkContext, target: Target, id: string, head: string) {
  const path = workFilePath(target.app, id);
  return git(context, target, ["show", `${head}:${path}`], "project-work-file-required");
}

export function taskReady(
  context: WorkContext,
  item: ItemRef,
  input: {
    readonly branch: string;
    readonly head: string;
    readonly base?: string;
    readonly summary: string;
    readonly evidence: string;
    readonly refreshPolicy: boolean;
  },
) {
  return mutate(context, item, "owner", async (store, actor, target) => {
    const record = exactTask(context, store, item);
    requireAnsweredDependencies(store, fenced(item, record));
    const branch = checkBranch(context, target, input.branch);
    const headSha = input.head;
    const requestedBase = input.base;
    const { refreshPolicy } = input;
    const policy = policySha(context, target);
    const previous = record.candidate;
    if (refreshPolicy) {
      ensure(
        record.state === "ready" && previous?.headSha === headSha && previous.policySha !== policy,
        "project-policy-refresh-unavailable",
      );
      ensure(
        previous.branch === branch &&
          (requestedBase === undefined || requestedBase === previous.baseSha),
        "project-candidate-conflict",
      );
      await verifyUnmerged(context, target, record, previous);
    }
    const baseSha =
      requestedBase ??
      (refreshPolicy ? previous?.baseSha : undefined) ??
      projectBase(context.git, target.checkout, trackingRef(target));
    const proof = projectCandidate(context.git, target.checkout, {
      baseSha,
      headSha,
      remoteRef: trackingRef(target),
    });
    checkTaskFile(item.app, record, candidateWorkFile(context, target, record.id, headSha));
    requireTaskReview(context, target, record, baseSha, headSha);
    return {
      ...readyProjectTask(
        store,
        actor,
        record.id,
        {
          baseSha,
          branch,
          evidence: input.evidence,
          headSha,
          policySha: policy,
          review: landingMode(context.layout),
          summary: input.summary,
          ...(previous?.headSha === headSha &&
          previous.policySha === policy &&
          previous.targetPolicySha === undefined
            ? {}
            : { targetPolicySha: hashPolicy(targetFields(context, target)) }),
        },
        refreshPolicy,
      ),
      changedPaths: proof.changedPaths,
    };
  });
}

/** `work pr`: open a pull or merge request for the pushed candidate, or link an existing one. */
export function taskPr(context: WorkContext, item: ItemRef, number?: number) {
  return mutate(context, item, "owner", async (store, actor, target) => {
    const record = exactTask(context, store, item);
    const candidate = candidateOf(record);
    if (number === undefined) {
      ensure(record.state === "ready" && candidate.review === "pr", "project-pr-review-required");
    } else {
      ensure(candidate.review === "pr", "project-pr-review-required");
    }
    changedPolicy(context, target, candidate);
    if (number === undefined && record.reviewRequest !== null) {
      return { duplicate: true, task: record };
    }
    refresh(context, target);
    if (number === undefined) {
      refresh(context, target, candidate.branch);
      const pushed = projectBase(
        context.git,
        target.checkout,
        `refs/remotes/${appRemote(target.app)}/${candidate.branch}`,
      );
      ensure(pushed === candidate.headSha, "project-review-head-mismatch");
    }
    requireTaskReview(context, target, record, candidate.baseSha, candidate.headSha);
    if (number !== undefined) {
      const review = await forge(context, target).read(number);
      checkReview(target, candidate, review);
      ensure(review.state !== "closed", "project-review-closed");
      return linkProjectReview(store, actor, record.id, candidate.headSha, review);
    }
    checkSharedCandidate(context, target, store, record.id);
    const review = await forge(context, target).create({
      base: target.branch,
      body: [
        candidate.summary,
        "",
        `Task: ${record.id}`,
        `Revision: ${candidate.headSha}`,
        `Checks: ${candidate.evidence}`,
      ].join("\n"),
      head: candidate.branch,
      headSha: candidate.headSha,
      title: record.title,
    });
    checkReview(target, candidate, review);
    return linkProjectReview(store, actor, record.id, candidate.headSha, review);
  });
}

function landing(target: Target, git: GitRunner, candidate: Candidate, review?: Review) {
  return projectLanding(
    git,
    target.checkout,
    { baseSha: candidate.baseSha, headSha: candidate.headSha, remoteRef: trackingRef(target) },
    review?.mergeSha == null
      ? undefined
      : { headSha: review.headSha, mergeSha: review.mergeSha, remoteRef: trackingRef(target) },
  );
}

async function readLinkedReview(
  context: WorkContext,
  target: Target,
  record: ProjectTask,
  candidate: Candidate,
): Promise<Review> {
  ensure(
    record.reviewRequest !== null &&
      record.reviewRequest.candidateRevision === record.candidateRevision,
    "project-review-link-required",
  );
  const review = await forge(context, target).read(record.reviewRequest.number);
  checkReview(target, candidate, review);
  return review;
}

function changedPolicy(context: WorkContext, target: Target, candidate: Candidate): void {
  ensure(
    candidate.review === landingMode(context.layout) &&
      candidate.policySha === policySha(context, target),
    "project-review-policy-changed",
  );
}

async function verifyUnmerged(
  context: WorkContext,
  target: Target,
  record: ProjectTask,
  candidate: Candidate,
): Promise<void> {
  originalTarget(context, target, candidate);
  if (candidate.review === "pr" && record.reviewRequest !== null) {
    const review = await readLinkedReview(context, target, record, candidate);
    ensure(review.state !== "merged", "project-merge-already-observed");
  }
  refresh(context, target);
  try {
    landing(target, context.git, candidate);
  } catch (error) {
    if (error instanceof StoreError && error.code === "project-candidate-not-landed") {
      return;
    }
    throw error;
  }
  throw new StoreError("project-merge-already-observed");
}

export function taskMerge(context: WorkContext, item: ItemRef) {
  return mutate(context, item, "owner", async (store, _actor, target) => {
    const record = exactTask(context, store, item);
    const candidate = candidateOf(record);
    ensure(record.state === "ready", "project-task-not-ready");
    changedPolicy(context, target, candidate);
    if (candidate.review === "pr") {
      const review = await readLinkedReview(context, target, record, candidate);
      ensure(review.state === "open", "project-review-not-open");
      refresh(context, target);
      requireTaskReview(context, target, record, candidate.baseSha, candidate.headSha);
      checkSharedCandidate(context, target, store, record.id);
      await forge(context, target).merge({
        base: target.branch,
        headSha: candidate.headSha,
        number: review.number,
      });
      // The provider may complete asynchronously. Verification reads the exact merge later.
      return { submitted: true, task: record };
    }
    if (requiredChecks(context.layout).length > 0) {
      const ci = await forge(context, target).verifyCi(candidate.headSha);
      ensure(ci.state === "passed", "project-candidate-checks-unverified");
    }
    refresh(context, target);
    projectCandidate(context.git, target.checkout, {
      baseSha: candidate.baseSha,
      headSha: candidate.headSha,
      remoteRef: trackingRef(target),
    });
    requireTaskReview(context, target, record, candidate.baseSha, candidate.headSha);
    checkSharedCandidate(context, target, store, record.id);
    git(
      context,
      target,
      ["push", "--", appRemote(target.app), `${candidate.headSha}:refs/heads/${target.branch}`],
      "project-push-unverified",
    );
    return { submitted: true, task: record };
  });
}

/**
 * `work verify`: observe the exact merge on the default branch and its required checks, record
 * the landing evidence and close the item. Without required checks, the evidence is the given
 * reference or the merge commit.
 */
export function taskVerify(context: WorkContext, item: ItemRef, evidence?: string) {
  return mutate(context, item, "owner", async (store, actor, target) => {
    const record = exactTask(context, store, item);
    if (record.state === "landed") {
      return { duplicate: true, task: record };
    }
    requireAnsweredDependencies(store, fenced(item, record));
    const candidate = candidateOf(record);
    originalTarget(context, target, candidate);
    let review: Review | undefined;
    if (candidate.review === "pr") {
      review = await readLinkedReview(context, target, record, candidate);
      ensure(review.state === "merged" && review.mergeSha !== null, "project-review-not-merged");
    }
    refresh(context, target);
    const proof = landing(target, context.git, candidate, review);
    const merged = mergeProjectTask(store, actor, record.id, candidate.headSha, proof.landedSha);
    if (requiredChecks(context.layout).length > 0) {
      const ci = await forge(context, target).verifyCi(proof.landedSha, target.branch);
      if (ci.state !== "passed") {
        return { ci, task: merged.task };
      }
      return {
        ci,
        ...landProjectTask(
          store,
          actor,
          record.id,
          candidate.headSha,
          proof.landedSha,
          `ci:${ci.sha}`,
        ),
      };
    }
    return landProjectTask(
      store,
      actor,
      record.id,
      candidate.headSha,
      proof.landedSha,
      evidence ?? `commit:${proof.landedSha}`,
    );
  });
}

/** The required checks' state for `sha` on the app's default branch: passed when none are set. */
export function requiredChecksState(context: WorkContext, app: App, sha: string) {
  if (requiredChecks(context.layout).length === 0) {
    return "passed" as const;
  }
  const target = targetOf(app);
  try {
    return forge(context, target).verifyCi(sha, target.branch).state;
  } catch (error) {
    if (error instanceof ForgeError) {
      throw new StoreError(error.code);
    }
    throw error;
  }
}
