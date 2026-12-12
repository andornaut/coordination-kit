// The question, hold and decision verbs as the CLI runs them: resolve the caller through the
// registry fence, apply one owner-checked write, then, when the write may have cleared the owner's
// last wake guard, attempt one guarded wake for it. A recorded answer is projected separately
// onto the caller's main work file, left unstaged, once it has a work item.
import { readFileSync } from "node:fs";

import { systemGit } from "../../core/git.ts";
import { resolveHarness } from "../../registry/resolve.ts";
import { registry, roleFilter, type StoreServiceContext, withStore } from "../context.ts";
import type { Store } from "../db.ts";
import { messageRows } from "../messages/messages.ts";
import { wakeRecipient, type WakeStatus } from "../messages/wake.ts";
import { type CallerOptions, resolveCaller, resolveOperator } from "../sessions/identity.ts";
import { type Actor, StoreError, type WorkRef } from "../types.ts";
import {
  appendDecisionLine,
  decisionLine,
  fileDecisionNumbers,
  mainWorkFile,
  type WorkFileTarget,
} from "./decisionLine.ts";
import {
  type HoldState,
  type HoldView,
  type PolicyHoldInput,
  policyHoldTarget,
  policyTargetCoversRole,
  releasePolicyHold,
  setPolicyHold,
} from "./policyHolds.ts";
import {
  type AnswerRequest,
  assignAnswerWork,
  cancelQuestion,
  closeLegacyQuestion,
  type DecisionRow,
  getQuestionDecision,
  listDecisions,
  listHolds,
  listQuestions,
  numberRecordedAnswer,
  openQuestion,
  type QuestionOption,
  type QuestionState,
  type QuestionView,
  type RecordedAnswer,
  recordQuestionAnswer,
  recordQuestionProjection,
  releaseHold,
  setHold,
} from "./questions.ts";

/** The answer verbs' context: the host name decision text must not contain. */
export interface AnswerContext extends StoreServiceContext {
  readonly hostname: string;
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

interface OwnerWake {
  readonly status: WakeStatus;
  /** When a direct wake could not surface the originals, the caller can pull them when safe. */
  readonly inboxPending?: { readonly count: number; readonly command: "msg inbox --include-body" };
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
    ...(count > 0 ? { inboxPending: { command: "msg inbox --include-body" as const, count } } : {}),
    status: wake.status,
  };
}

export async function storeQuestionOpen(
  context: StoreServiceContext,
  options: CallerOptions,
  request: {
    readonly id?: string;
    readonly title: string;
    readonly work?: string;
    readonly options?: readonly QuestionOption[];
    readonly dependsOn?: readonly WorkRef[];
  },
): Promise<QuestionOutput> {
  const roles = registry(context);
  const actor = resolveCaller(roles, context.env, options);
  const harness = resolveHarness(roles, actor.role);
  const input =
    harness === "codex" || request.dependsOn !== undefined
      ? {
          ...request,
          codex: { dependsOn: request.dependsOn ?? [], thread: actor.nativeId },
          harness,
        }
      : { ...request, harness };
  return withStore(context, (store) => ({ ...openQuestion(store, actor, input), schema: 1 }));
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

/** An answer with no work item yet: nothing to number or write until a work ID is supplied. */
function unlinkedProjection(result: {
  readonly question: QuestionView;
  readonly duplicate: boolean;
}): AnswerProjectionOutput {
  return {
    decision: null,
    duplicate: result.duplicate,
    question: result.question,
    schema: 1,
    workFile: { path: null, reason: "question-work-required", status: "pending", written: false },
  };
}

function answerProjection(
  context: AnswerContext,
  options: CallerOptions,
  id: string,
  step: { readonly request?: AnswerRequest; readonly work?: string; readonly wake: true },
): Promise<AnswerOutput>;
function answerProjection(
  context: AnswerContext,
  options: CallerOptions,
  id: string,
  step: { readonly request?: AnswerRequest; readonly work?: string; readonly wake: false },
): Promise<AnswerProjectionOutput>;
function answerProjection(
  context: AnswerContext,
  options: CallerOptions,
  id: string,
  step: { readonly request?: AnswerRequest; readonly work?: string; readonly wake: boolean },
): Promise<AnswerProjectionOutput | AnswerOutput> {
  const roles = registry(context);
  const actor = resolveCaller(roles, context.env, options);
  return withStore(context, async (store) => {
    const recorded = recordQuestionAnswer(context.hostname, store, actor, id, step.request);
    const result =
      step.work === undefined
        ? recorded
        : { ...recorded, question: assignAnswerWork(store, actor, id, step.work).question };
    const work = result.question.answer!.work;
    if (work === null && !step.wake) {
      throw new StoreError("question-work-required");
    }
    const projected =
      work === null
        ? unlinkedProjection(result)
        : projectAnswer(store, actor, result, () =>
            mainWorkFile(systemGit(context.env), context.layout, roles, actor.role, work),
          );
    return step.wake
      ? { ...projected, wake: await wakeOwner(context, store, actor.role) }
      : projected;
  });
}

/**
 * Record the explicit answer, then independently attempt its Markdown projection and a wake. An
 * answer with no work item closes the question and waits for `question project --work`.
 */
export function storeQuestionAnswer(
  context: AnswerContext,
  options: CallerOptions,
  id: string,
  request: AnswerRequest,
): Promise<AnswerOutput> {
  return answerProjection(context, options, id, { request, wake: true });
}

/**
 * Retry only the Markdown projection of the caller's recorded answer. `work` supplies the work
 * item of an answer recorded without one; an answer with neither is `question-work-required`.
 */
export function storeQuestionProject(
  context: AnswerContext,
  options: CallerOptions,
  id: string,
  work?: string,
): Promise<AnswerProjectionOutput> {
  return answerProjection(context, options, id, {
    wake: false,
    ...(work === undefined ? {} : { work }),
  });
}

/** The owning role of a question still pending in the store, or null; for refusal guidance. */
export async function storePendingQuestionOwner(
  context: StoreServiceContext,
  id: string,
): Promise<string | null> {
  return withStore(
    context,
    (store) =>
      listQuestions(store, { states: ["pending"] }).find((question) => question.id === id)?.role ??
      null,
    { createMissing: false },
  );
}

export async function storeQuestionCancel(
  context: StoreServiceContext,
  options: CallerOptions,
  id: string,
  reason: string,
): Promise<QuestionOutput & { readonly wake: OwnerWake }> {
  const actor = resolveCaller(registry(context), context.env, options);
  return withStore(context, async (store) => {
    const result = cancelQuestion(store, actor, id, reason);
    return { ...result, schema: 1 as const, wake: await wakeOwner(context, store, actor.role) };
  });
}

/** CLEANUP (added 2026-11-25): see `closeLegacyQuestion`. */
export async function storeQuestionCloseLegacy(
  context: StoreServiceContext,
  options: CallerOptions,
  request: { readonly id: string; readonly reason: string; readonly approval: string },
): Promise<QuestionOutput & { readonly approval: string; readonly wake: OwnerWake }> {
  const actor = resolveCaller(registry(context), context.env, options);
  return withStore(context, async (store) => {
    const result = closeLegacyQuestion(store, actor, request);
    return { ...result, schema: 1 as const, wake: await wakeOwner(context, store, actor.role) };
  });
}

function displayAuthor(context: StoreServiceContext, by: string) {
  return context.generation && by !== "user" ? context.generation.identity.publicName(by) : by;
}

function displayQuestion(context: StoreServiceContext, row: QuestionView): QuestionView {
  if (!context.generation) {
    return row;
  }
  return {
    ...row,
    role: context.generation.identity.publicName(row.role),
    ...(row.answer ? { answer: { ...row.answer, by: displayAuthor(context, row.answer.by) } } : {}),
  };
}

function displayHold(context: StoreServiceContext, value: HoldView): HoldView {
  if (!context.generation) {
    return value;
  }
  const { publicName } = context.generation.identity;
  const role = value.role === null ? null : publicName(value.role);
  const { policy } = value;
  if (!policy) {
    return { ...value, role };
  }
  const target =
    policy.target.kind === "role"
      ? { ...policy.target, role: publicName(policy.target.role) }
      : policy.target;
  return {
    ...value,
    policy: {
      ...policy,
      issuer: policy.issuer === null ? null : publicName(policy.issuer),
      target,
    },
    role,
    scope: target.kind === "role" ? `role:${target.role}` : value.scope,
  };
}

export async function storeQuestionList(
  context: StoreServiceContext,
  filter: { readonly role?: string; readonly states?: readonly QuestionState[] },
): Promise<{ readonly schema: 1; readonly questions: readonly QuestionView[] }> {
  return withStore(
    context,
    (store) => ({
      questions: listQuestions(store, roleFilter(context, filter)).map((row) =>
        displayQuestion(context, row),
      ),
      schema: 1 as const,
    }),
    { createMissing: false },
  );
}

export async function storeHoldSet(
  context: StoreServiceContext,
  options: CallerOptions,
  request: { readonly id: string; readonly scope: string; readonly reason: string },
): Promise<HoldOutput> {
  const actor = resolveCaller(registry(context), context.env, options);
  return withStore(context, (store) => ({ ...setHold(store, actor, request), schema: 1 as const }));
}

export async function storeHoldRelease(
  context: StoreServiceContext,
  options: CallerOptions,
  id: string,
): Promise<HoldOutput & { readonly wake: OwnerWake }> {
  const actor = resolveCaller(registry(context), context.env, options);
  return withStore(context, async (store) => {
    const result = releaseHold(store, actor, id);
    return { ...result, schema: 1 as const, wake: await wakeOwner(context, store, actor.role) };
  });
}

export async function storePolicyHoldSet(
  context: StoreServiceContext,
  options: CallerOptions,
  request: PolicyHoldInput,
): Promise<HoldOutput> {
  const roles = registry(context);
  const actor = resolveOperator(roles, context.env, options);
  const target = policyHoldTarget(request.scope);
  const { apps, games, kits } = context.layout.config;
  if (target.kind === "role" && !Object.hasOwn(roles.roles, target.role)) {
    throw new StoreError("policy-role-unregistered");
  }
  if (target.kind === "app" && !Object.hasOwn(apps, target.app)) {
    throw new StoreError("policy-app-unregistered");
  }
  if (
    target.kind === "work" &&
    !(context.layout.mode === "legacy" && target.repository === "game-coordinator") &&
    target.repository !== context.layout.project?.project.id &&
    !Object.hasOwn(games, target.repository) &&
    !Object.hasOwn(kits, target.repository)
  ) {
    throw new StoreError("policy-repository-unregistered");
  }
  return withStore(context, (store) => ({
    ...setPolicyHold(store, { layout: context.layout, registry: roles }, actor, request),
    schema: 1,
  }));
}

export async function storePolicyHoldRelease(
  context: StoreServiceContext,
  options: CallerOptions,
  request: { readonly id: string; readonly approval: string },
): Promise<
  HoldOutput & {
    readonly wakes: readonly (OwnerWake & { readonly role: string })[];
  }
> {
  const roles = registry(context);
  const actor = resolveOperator(roles, context.env, options);
  return withStore(context, async (store) => {
    const result = releasePolicyHold(
      store,
      { layout: context.layout, registry: roles },
      actor,
      request,
    );
    const targets = Object.keys(roles.roles)
      .sort()
      .filter((role) => policyTargetCoversRole(result.hold.policy.target, role, context.layout));
    const wakes = await Promise.all(
      targets.map(async (role) => ({ role, ...(await wakeOwner(context, store, role)) })),
    );
    return { ...result, schema: 1, wakes };
  });
}

export async function storeHoldList(
  context: StoreServiceContext,
  filter: { readonly role?: string; readonly states?: readonly HoldState[] },
): Promise<{ readonly schema: 1; readonly holds: readonly HoldView[] }> {
  return withStore(
    context,
    (store) => ({
      holds: listHolds(store, roleFilter(context, filter), context.layout).map((row) =>
        displayHold(context, row),
      ),
      schema: 1 as const,
    }),
    {
      createMissing: false,
    },
  );
}

export async function storeDecisionList(
  context: StoreServiceContext,
  filter: { readonly work?: string; readonly role?: string },
): Promise<{ readonly schema: 1; readonly decisions: readonly DecisionRow[] }> {
  return withStore(
    context,
    (store) => ({
      decisions: listDecisions(store, roleFilter(context, filter)).map((row) =>
        context.generation
          ? {
              ...row,
              by: displayAuthor(context, row.by),
              role: context.generation.identity.publicName(row.role),
            }
          : row,
      ),
      schema: 1 as const,
    }),
    { createMissing: false },
  );
}
