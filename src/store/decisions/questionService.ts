// The question and hold verbs as the CLI runs them: identify the caller from its session binding
// (or as the operator), apply one owner-checked write, then, when the write may have cleared a
// role's last wake guard, attempt one guarded wake for it. A recorded answer is projected
// separately onto the question owner's main work file, left unstaged, once it has a work item.
import { readFileSync } from "node:fs";

import { splitRoleKey } from "../../core/address.ts";
import { resolveHarness } from "../../registry/resolve.ts";
import { addressedRoles } from "../addresses.ts";
import { registry, type StoreServiceContext, withStore } from "../context.ts";
import type { Store } from "../db.ts";
import { messageRows } from "../messages/messages.ts";
import { wakeRecipient, type WakeStatus } from "../messages/wake.ts";
import { identifyCaller, identifySession } from "../sessions/identity.ts";
import { type Actor, ensure, StoreError, type WorkItem, type WorkRef } from "../types.ts";
import {
  appendDecisionLine,
  decisionLine,
  fileDecisionNumbers,
  type WorkFileTarget,
} from "./decisionLine.ts";
import {
  type AnswerRequest,
  assignAnswerWork,
  cancelQuestion,
  type DecisionRow,
  getQuestionDecision,
  type HoldState,
  holdTarget,
  type HoldView,
  keepAnswerInStore,
  listHolds,
  listQuestions,
  numberRecordedAnswer,
  openQuestion,
  type QuestionOption,
  questionOwner,
  type QuestionState,
  type QuestionView,
  type RecordedAnswer,
  recordQuestionAnswer,
  recordQuestionProjection,
  releaseHold,
  setHold,
} from "./questions.ts";

/**
 * The answer verbs' context: the host name decision text must not contain, and the work file a
 * decision line of `owner`'s question goes to: `<app path>/docs/work/<work>.md` in the main
 * checkout of the owner's app.
 */
export interface AnswerContext extends StoreServiceContext {
  readonly hostname: string;
  readonly workFile: (owner: string, work: string) => WorkFileTarget;
}

export interface QuestionOutput {
  readonly schema: 1;
  readonly question: QuestionView;
  readonly duplicate: boolean;
}

interface AnswerProjectionOutput extends QuestionOutput {
  readonly decision: DecisionRow | null;
  /** The main checkout work file, left unstaged when changed. */
  readonly workFile: {
    readonly path: string | null;
    readonly written: boolean;
    readonly status: RecordedAnswer["projection"]["status"];
    readonly reason: string | null;
  };
}

export interface OwnerWake {
  readonly status: WakeStatus;
  /** When a direct wake could not surface the originals, the caller can pull them when safe. */
  readonly inboxPending?: { readonly count: number; readonly command: "msg inbox" };
}

export interface AnswerOutput extends AnswerProjectionOutput {
  readonly wake: OwnerWake;
}

export interface HoldOutput {
  readonly schema: 1;
  readonly hold: HoldView;
  readonly duplicate: boolean;
}

/** One guarded wake for `role`, which wakes only when it is wake-pending with undelivered messages. */
export async function wakeOwner(
  context: StoreServiceContext,
  store: Store,
  role: string,
): Promise<OwnerWake> {
  const wake = await wakeRecipient(
    {
      env: context.env,
      layout: context.layout,
      store,
      ...(context.ports === undefined ? {} : { ports: context.ports }),
    },
    role,
  );
  const deferred = wake.status !== "accepted" && wake.status !== "none";
  const count = deferred ? messageRows(store, role, ["sent"]).length : 0;
  return {
    ...(count > 0 ? { inboxPending: { command: "msg inbox" as const, count } } : {}),
    status: wake.status,
  };
}

/**
 * The work ID of `work` for a question owned by `owner`: a question's work item, and the work
 * file its decision lines go to, belong to the owner's app. Another app's item is
 * `work-app-mismatch`.
 */
function ownedWork(owner: string, work: WorkItem): string {
  ensure(splitRoleKey(owner).app === work.app, "work-app-mismatch");
  return work.id;
}

/** Record a question owned by the calling session's role. */
export async function storeQuestionOpen(
  context: StoreServiceContext & { readonly reservedQuestionId?: string },
  request: {
    readonly id?: string;
    readonly message?: string;
    readonly title: string;
    readonly work?: WorkItem;
    readonly options?: readonly QuestionOption[];
    readonly dependsOn?: readonly WorkRef[];
  },
): Promise<QuestionOutput> {
  const roles = registry(context);
  const actor = identifySession(roles, context.env);
  const harness = resolveHarness(roles, actor.role);
  const { dependsOn, work, ...question } = request;
  const input = {
    ...question,
    ...(work === undefined ? {} : { work: ownedWork(actor.role, work) }),
    harness,
    ...(harness === "codex" || dependsOn !== undefined
      ? { codex: { dependsOn: dependsOn ?? [], thread: actor.nativeId } }
      : {}),
  };
  return withStore(context, (store) => ({
    ...openQuestion(store, actor, input, context.reservedQuestionId),
    schema: 1,
  }));
}

function fileResult<T>(operation: () => T): { value: T } | { reason: string } {
  try {
    return { value: operation() };
  } catch (error) {
    return { reason: error instanceof StoreError ? error.code : "work-file-io-failed" };
  }
}

const ALLOCATION_FAILURES = new Set([
  "decision-numbers-exhausted",
  "decision-predecessor-pending",
  "invalid-supersedes",
]);

function projectAnswer(
  store: Store,
  actor: Actor,
  result: { readonly question: QuestionView; readonly duplicate: boolean },
  workFile: () => WorkFileTarget,
): AnswerProjectionOutput {
  const { id } = result.question;
  function finish(
    path: string | null,
    write: { value: boolean } | { reason: string },
  ): AnswerProjectionOutput {
    const projection: RecordedAnswer["projection"] =
      "reason" in write
        ? { reason: write.reason, status: "failed" }
        : { reason: null, status: "applied" };
    return {
      decision: getQuestionDecision(store, actor, id),
      duplicate: result.duplicate,
      question: recordQuestionProjection(store, actor, id, projection),
      schema: 1,
      workFile: { path, written: "value" in write && write.value, ...projection },
    };
  }

  // The receipt is already durable. Numbering commits before the file write, so a retry after a
  // process interruption can always recognise and verify the exact projected line.
  const allocation = store.transaction(() => {
    const file = fileResult(workFile);
    if ("reason" in file) {
      return finish(null, file);
    }
    const { path } = file.value;
    const numbers = fileResult(() => fileDecisionNumbers(readFileSync(path, "utf8")));
    if ("reason" in numbers) {
      return finish(path, numbers);
    }
    try {
      return numberRecordedAnswer(store, actor, id, numbers.value);
    } catch (error) {
      if (error instanceof StoreError && ALLOCATION_FAILURES.has(error.code)) {
        return finish(path, { reason: error.code });
      }
      throw error;
    }
  });
  if ("schema" in allocation) {
    return allocation;
  }
  return store.transaction(() => {
    const file = fileResult(workFile);
    if ("reason" in file) {
      return finish(null, file);
    }
    const { path } = file.value;
    const { decision, n } = allocation;
    return finish(
      path,
      fileResult(() =>
        appendDecisionLine(
          path,
          n,
          decisionLine({
            at: decision.at,
            by: decision.by,
            n,
            question: decision.question,
            supersedes: decision.supersedes?.split("/").at(-1) ?? null,
            text: decision.text,
          }),
        ),
      ),
    );
  });
}

/** No Markdown access for unlinked or permanently store-only answers. */
function skippedProjection(result: {
  readonly question: QuestionView;
  readonly duplicate: boolean;
}): AnswerProjectionOutput {
  return {
    decision: null,
    duplicate: result.duplicate,
    question: result.question,
    schema: 1,
    workFile:
      result.question.answer!.projection.status === "store-only"
        ? { path: null, reason: null, status: "store-only", written: false }
        : { path: null, reason: "question-work-required", status: "pending", written: false },
  };
}

/** An answer request whose work reference names its app. */
export type AnswerWorkRequest = Omit<AnswerRequest, "work"> & { readonly work?: WorkItem };

function answerProjection(
  context: AnswerContext,
  id: string,
  step: { readonly request?: AnswerWorkRequest; readonly work?: WorkItem; readonly wake: true },
): Promise<AnswerOutput>;
function answerProjection(
  context: AnswerContext,
  id: string,
  step: { readonly request?: AnswerWorkRequest; readonly work?: WorkItem; readonly wake: false },
): Promise<AnswerProjectionOutput>;
function answerProjection(
  context: AnswerContext,
  id: string,
  step: {
    readonly request?: AnswerWorkRequest;
    readonly work?: WorkItem;
    readonly wake: boolean;
  },
): Promise<AnswerProjectionOutput | AnswerOutput> {
  const roles = registry(context);
  const actor = identifyCaller(roles, context.env);
  return withStore(context, async (store) => {
    // An unknown question is refused by the answer itself.
    const questionRole = questionOwner(store, id);
    const workOf = (work: WorkItem) =>
      questionRole === null ? work.id : ownedWork(questionRole, work);
    let request: AnswerRequest | undefined;
    if (step.request !== undefined) {
      const { work, ...rest } = step.request;
      request = { ...rest, ...(work === undefined ? {} : { work: workOf(work) }) };
    }
    const recorded = recordQuestionAnswer(context.hostname, store, actor, id, request);
    const result =
      step.work === undefined
        ? recorded
        : {
            ...recorded,
            question: assignAnswerWork(store, actor, id, workOf(step.work)).question,
          };
    const owner = result.question.role;
    const work = result.question.answer!.work;
    if (work === null && !step.wake) {
      throw new StoreError("question-work-required");
    }
    const projected =
      work === null || result.question.answer!.projection.status === "store-only"
        ? skippedProjection(result)
        : projectAnswer(store, actor, result, () => context.workFile(owner, work));
    return step.wake ? { ...projected, wake: await wakeOwner(context, store, owner) } : projected;
  });
}

/**
 * Record the explicit answer, then independently attempt its Markdown projection and a wake of the
 * question's owner. An answer with no work item closes the question and waits for
 * `question link --work`. The decision line goes to `<app path>/docs/work/<id>.md` in the main
 * checkout of the owner's app.
 */
export function storeQuestionAnswer(
  context: AnswerContext,
  id: string,
  request: AnswerWorkRequest,
): Promise<AnswerOutput> {
  return answerProjection(context, id, { request, wake: true });
}

/**
 * Link or retry only the Markdown projection of a recorded answer. `work` supplies the work item
 * of an answer recorded without one; an answer with neither is `question-work-required`.
 * `storeOnly` keeps a linked unnumbered answer in the store only.
 */
export function storeQuestionLink(
  context: AnswerContext,
  id: string,
  work?: WorkItem,
  storeOnly = false,
): Promise<AnswerProjectionOutput> {
  if (storeOnly) {
    const actor = identifyCaller(registry(context), context.env);
    return withStore(context, (store) => {
      const role = questionOwner(store, id);
      const linked =
        work === undefined ? undefined : role === null ? work.id : ownedWork(role, work);
      return skippedProjection(keepAnswerInStore(store, actor, id, linked));
    });
  }
  return answerProjection(context, id, { wake: false, ...(work === undefined ? {} : { work }) });
}

/** The owning role of a question still pending in the store, or null; for refusal guidance. */
export async function storePendingQuestionOwner(
  context: StoreServiceContext,
  id: string,
): Promise<string | null> {
  return withStore(
    context,
    (store) =>
      listQuestions(store, { states: ["pending"] }).find((row) => row.id === id)?.role ?? null,
    { createMissing: false },
  );
}

/** Cancel a pending question, then attempt one guarded wake of its owner. */
export async function storeQuestionCancel(
  context: StoreServiceContext,
  id: string,
  reason: string,
): Promise<QuestionOutput & { readonly wake: OwnerWake }> {
  const actor = identifyCaller(registry(context), context.env);
  return withStore(context, async (store) => {
    const result = cancelQuestion(store, actor, id, reason);
    return {
      ...result,
      schema: 1 as const,
      wake: await wakeOwner(context, store, result.question.role),
    };
  });
}

/** Configured role keys the list selectors name, or every role without one. */
function selection(context: StoreServiceContext, addresses: readonly string[]) {
  return addresses.length === 0
    ? {}
    : { roles: addressedRoles(context.layout, addresses, "unknown-address") };
}

/** Questions in opening order, optionally owned by the addressed roles. */
export async function storeQuestionList(
  context: StoreServiceContext,
  filter: { readonly addresses: readonly string[]; readonly states?: readonly QuestionState[] },
): Promise<{ readonly schema: 1; readonly questions: readonly QuestionView[] }> {
  const roles = selection(context, filter.addresses);
  return withStore(
    context,
    (store) => ({
      questions: listQuestions(store, {
        ...roles,
        ...(filter.states === undefined ? {} : { states: filter.states }),
      }),
      schema: 1 as const,
    }),
    { createMissing: false },
  );
}

/**
 * The scope a hold target selects: `APP` every role of a configured app (`app:<APP>`, which also
 * covers roles added later), `APP/ROLE` one role (`role` when it is the owner itself), and
 * `APP:WORK_ID` one work item of a configured app.
 */
function holdTargetScope(context: StoreServiceContext, owner: string, target: string): string {
  const at = target.indexOf(":");
  if (at < 0) {
    const [role] = addressedRoles(context.layout, [target], "unknown-address");
    if (splitRoleKey(target).role === null) {
      return `app:${target}`;
    }
    return role === owner ? "role" : `role:${role!}`;
  }
  const app = target.slice(0, at);
  ensure(Object.hasOwn(context.layout.config.apps, app), "unknown-address");
  return `work:${app}:${target.slice(at + 1)}`;
}

/** Set a hold owned by the caller on an addressed app or role, or an `APP:WORK_ID` work item. */
export async function storeHoldSet(
  context: StoreServiceContext,
  request: { readonly id?: string; readonly target: string; readonly reason: string },
): Promise<HoldOutput> {
  const actor = identifyCaller(registry(context), context.env);
  const scope = holdTargetScope(context, actor.role!, request.target);
  return withStore(context, (store) => ({
    ...setHold(store, actor, {
      reason: request.reason,
      scope,
      ...(request.id === undefined ? {} : { id: request.id }),
    }),
    schema: 1 as const,
  }));
}

/**
 * Release a hold, then attempt one guarded wake of each role it held: the role of a role hold,
 * every configured role of an app hold's app, none for a work hold.
 */
export async function storeHoldRelease(
  context: StoreServiceContext,
  id: string,
): Promise<HoldOutput & { readonly wakes: readonly (OwnerWake & { readonly role: string })[] }> {
  const actor = identifyCaller(registry(context), context.env);
  return withStore(context, async (store) => {
    const result = releaseHold(store, actor, id);
    const held = holdTarget(store, id);
    const { apps } = context.layout.config;
    const roles =
      held === null
        ? []
        : "role" in held
          ? [held.role]
          : Object.hasOwn(apps, held.app)
            ? apps[held.app]!.roles
            : [];
    const wakes = [];
    for (const role of roles) {
      // eslint-disable-next-line no-await-in-loop
      wakes.push({ role, ...(await wakeOwner(context, store, role)) });
    }
    return { ...result, schema: 1 as const, wakes };
  });
}

/** Holds in setting order, optionally owned by or holding the addressed roles or their apps. */
export async function storeHoldList(
  context: StoreServiceContext,
  filter: { readonly addresses: readonly string[]; readonly states?: readonly HoldState[] },
): Promise<{ readonly schema: 1; readonly holds: readonly HoldView[] }> {
  const roles = selection(context, filter.addresses);
  return withStore(
    context,
    (store) => ({
      holds: listHolds(store, {
        ...roles,
        ...(filter.states === undefined ? {} : { states: filter.states }),
      }),
      schema: 1 as const,
    }),
    { createMissing: false },
  );
}
