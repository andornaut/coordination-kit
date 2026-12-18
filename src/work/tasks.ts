// Items proposed in the store with `work propose`. The owner performs external actions explicitly,
// using the item's recorded candidate and review policy as the merge fence. Git operations run in
// the checkout holding the item's app. A proposal without a recorded candidate whose work file is
// on the app's default branch is a work-file item: the file is authoritative and the proposal
// record is history.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { createForge, type ForgeCi, ForgeError } from "../adapters/forge/index.ts";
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
import { ensure, ReasonedStoreError, reasonLine, StoreError } from "../store/types.ts";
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
import { CI_TIMEOUT_SECONDS, SYSTEM_CI_CLOCK, waitForCi } from "./ci.ts";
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
type TaskAction<T> = (store: Store, actor: ProjectTaskActor, target: Target) => T | Promise<T>;

/** Run `action` in the store once the caller may take `route` on the item. */
function authorized<T>(
  context: WorkContext,
  item: ItemRef,
  route: Route,
  action: TaskAction<T>,
  proposed?: string,
): Promise<T> {
  const target = targetOf(item.app);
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
}

/** A forge failure is refused with its code. */
async function forgeRefusal<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ForgeError) {
      throw new StoreError(error.code);
    }
    throw error;
  }
}

/** Read the item for an authorized caller without the task lock, as before a CI wait. */
function inspect<T>(context: WorkContext, item: ItemRef, action: TaskAction<T>): Promise<T> {
  return forgeRefusal(() => authorized(context, item, "owner", action));
}

async function mutate<T>(
  context: WorkContext,
  item: ItemRef,
  route: Route,
  action: TaskAction<T>,
  proposed?: string,
): Promise<T> {
  try {
    // Keep a task update and its external action ordered. The store itself still uses short
    // transactions. Closing the command releases the process-owned lock.
    const lock = join(context.layout.varDir, "project-tasks.lock");
    return await forgeRefusal(() =>
      withLock(lock, () => authorized(context, item, route, action, proposed), {
        nonBlocking: true,
      }),
    );
  } catch (error) {
    if (error instanceof LockBusy) {
      throw new StoreError("project-operation-in-progress");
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

/** The forge the policy names: read from the remote only when PR review uses it. */
function policyForge(context: WorkContext, target: Target): RemoteForge | undefined {
  if (landingMode(context.layout) !== "pr") {
    return undefined;
  }
  return remoteForge(context.git, target.checkout, appRemote(target.app));
}

function forgeOf(context: WorkContext, found: RemoteForge) {
  const method = mergeMethod(context.layout);
  return createForge({ ...found, ...(method === undefined ? {} : { mergeMethod: method }) });
}

function forge(context: WorkContext, target: Target) {
  return forgeOf(context, remoteForge(context.git, target.checkout, appRemote(target.app)));
}

/**
 * Every CI run on `sha` once none is still running or `timeoutSeconds` pass, on GitLab only those
 * for the branch `base`. Undefined when the checkout has no remote or its remote names no
 * supported forge: then there is no CI to wait for. A forge failure is refused with its code.
 */
async function commitCi(
  context: WorkContext,
  target: Target,
  sha: string,
  base: string | undefined,
  timeoutSeconds: number,
): Promise<ForgeCi | undefined> {
  if (target.remote === null) {
    return undefined;
  }
  let found: RemoteForge;
  try {
    found = remoteForge(context.git, target.checkout, target.remote);
  } catch (error) {
    if (error instanceof StoreError && error.code === "project-forge-unconfigured") {
      return undefined;
    }
    throw error;
  }
  const adapter = forgeOf(context, found);
  return forgeRefusal(() =>
    waitForCi(context.ciClock ?? SYSTEM_CI_CLOCK, timeoutSeconds, () => adapter.readCi(sha, base)),
  );
}

/** The runs of `ci` in `state`, named for a refusal reason. */
function runsIn(ci: ForgeCi, state: ForgeCi["state"]): string {
  if (ci.runs.length === 0) {
    return "no CI run was reported on the commit yet";
  }
  return reasonLine(
    ci.runs
      .filter((run) => run.state === state)
      .map(({ name }) => name)
      .join(", "),
  );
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

/**
 * `work merge`: merge a ready candidate through its linked review, or without PR review push it to
 * the default branch once every CI run on it has passed. The CI wait runs before the task lock.
 */
export async function taskMerge(
  context: WorkContext,
  item: ItemRef,
  ciTimeout = CI_TIMEOUT_SECONDS,
) {
  const pending = await inspect(context, item, (store) => exactTask(context, store, item));
  const pushed =
    pending.state === "ready" && pending.candidate != null && pending.candidate.review !== "pr"
      ? pending.candidate.headSha
      : null;
  const ci =
    pushed === null
      ? undefined
      : await commitCi(context, targetOf(item.app), pushed, undefined, ciTimeout);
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
    if (candidate.headSha !== pushed) {
      throw new ReasonedStoreError(
        "project-operation-in-progress",
        "the candidate changed while its CI ran; run work merge again",
      );
    }
    if (ci?.state === "failed") {
      throw new ReasonedStoreError("project-candidate-checks-failed", runsIn(ci, "failed"));
    }
    if (ci?.state === "pending") {
      throw new ReasonedStoreError("project-candidate-checks-pending", runsIn(ci, "pending"));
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

/** The linked review of a PR candidate, which must be merged, and the candidate's landing. */
async function landedProof(
  context: WorkContext,
  target: Target,
  record: ProjectTask,
  candidate: Candidate,
) {
  let review: Review | undefined;
  if (candidate.review === "pr") {
    review = await readLinkedReview(context, target, record, candidate);
    ensure(review.state === "merged" && review.mergeSha !== null, "project-review-not-merged");
  }
  refresh(context, target);
  return landing(target, context.git, candidate, review);
}

/**
 * `work verify`: observe the exact merge on the default branch, wait for every CI run on it, record
 * the landing evidence and close the item. While a run has failed or is still running at the end
 * of the wait, the merge is recorded and the result reports `ci`. The evidence is the CI of the
 * merge when it has runs, else the given reference or the merge commit. The CI wait runs before
 * the task lock.
 */
export async function taskVerify(
  context: WorkContext,
  item: ItemRef,
  evidence?: string,
  ciTimeout = CI_TIMEOUT_SECONDS,
) {
  // The checks before the wait repeat under the lock, as the item may change meanwhile.
  const landed = await inspect(context, item, async (store, _actor, target) => {
    const record = exactTask(context, store, item);
    if (record.state === "landed") {
      return null;
    }
    requireAnsweredDependencies(store, fenced(item, record));
    const candidate = candidateOf(record);
    originalTarget(context, target, candidate);
    return (await landedProof(context, target, record, candidate)).landedSha;
  });
  const ci =
    landed === null
      ? undefined
      : await commitCi(context, targetOf(item.app), landed, targetOf(item.app).branch, ciTimeout);
  return mutate(context, item, "owner", async (store, actor, target) => {
    const record = exactTask(context, store, item);
    if (record.state === "landed") {
      return { duplicate: true, task: record };
    }
    requireAnsweredDependencies(store, fenced(item, record));
    const candidate = candidateOf(record);
    originalTarget(context, target, candidate);
    const proof = await landedProof(context, target, record, candidate);
    if (ci !== undefined && ci.sha !== proof.landedSha) {
      throw new ReasonedStoreError(
        "project-operation-in-progress",
        "the merge changed while its CI ran; run work verify again",
      );
    }
    const merged = mergeProjectTask(store, actor, record.id, candidate.headSha, proof.landedSha);
    if (ci !== undefined && ci.state !== "passed") {
      return { ci, task: merged.task };
    }
    return {
      ...(ci === undefined ? {} : { ci }),
      ...landProjectTask(
        store,
        actor,
        record.id,
        candidate.headSha,
        proof.landedSha,
        ci !== undefined && ci.runs.length > 0
          ? `ci:${ci.sha}`
          : (evidence ?? `commit:${proof.landedSha}`),
      ),
    };
  });
}

/**
 * The CI of `sha` on the app's default branch after the wait, for `work verify` of a work-file
 * item. Undefined when the app's remote names no supported forge.
 */
export function defaultBranchCi(
  context: WorkContext,
  app: App,
  sha: string,
  ciTimeout = CI_TIMEOUT_SECONDS,
): Promise<ForgeCi | undefined> {
  const target = targetOf(app);
  return commitCi(context, target, sha, target.branch, ciTimeout);
}
