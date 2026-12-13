// The question, hold and decision verbs as the CLI runs them: resolve the caller through the
// registry fence, apply one owner-checked write, then, when the write may have cleared the owner's
// last wake guard, attempt one guarded wake for it. A recorded answer is projected separately
// onto the caller's main work file, left unstaged, once it has a work item.
import { readFileSync } from "node:fs";

import { systemGit } from "../../core/git.ts";
import { resolveHarness, UnknownRole } from "../../registry/resolve.ts";
import type { Registry } from "../../registry/schema.ts";
import {
  optionalRegistry,
  registry,
  roleAddress,
  roleFilter,
  type StoreServiceContext,
  withStore,
} from "../context.ts";
import type { Store } from "../db.ts";
import { messageRows } from "../messages/messages.ts";
import { wakeRecipient, type WakeStatus } from "../messages/wake.ts";
import { type CallerOptions, resolveCaller, resolveOperator } from "../sessions/identity.ts";
import { type Actor, ensure, StoreError, type WorkRef } from "../types.ts";
import {
  appendDecisionLine,
  decisionLine,
  fileDecisionNumbers,
  mainWorkFile,
  type WorkFileTarget,
} from "./decisionLine.ts";
import {
  displayPolicyHold,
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
  keepAnswerInStore,
  listDecisions,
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
  regularHoldOwner,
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

/** A supplied native witness cannot be used with a different explicit caller or worker. */
export function requireLifecycleCaller(
  context: Pick<StoreServiceContext, "generation">,
  options: CallerOptions,
): void {
  const native = context.generation?.native;
  if (native) {
    ensure(
      (options.nativeId === undefined || options.nativeId === native.caller?.conversation) &&
        options.worker === undefined,
      "native-caller",
    );
  }
}

/** One guarded wake for `role`, which wakes only when it is wake-pending with undelivered messages. */
export async function wakeOwner(
  context: StoreServiceContext,
  store: Store,
  role: string,
): Promise<OwnerWake> {
  const { generation } = context;
  const native = generation?.native;
  if (
    generation &&
    !(
      native?.connect &&
      native.recipient?.harness === "codex" &&
      native.recipient.role === generation.identity.publicName(role)
    )
  ) {
    const count = messageRows(store, role, ["sent"]).length;
    return count === 0
      ? { status: "none" }
      : { inboxPending: { command: "msg inbox --include-body", count }, status: "guarded" };
  }
  const wake = await wakeRecipient(
    {
      ...(generation === undefined ? {} : { generation }),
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

interface AttributionOptions extends CallerOptions {
  readonly role?: string;
}

type RoleActor = Actor & { readonly role: string };

function workspaceActor(
  context: StoreServiceContext,
  roles: Registry,
  options: AttributionOptions,
): RoleActor | undefined {
  ensure(
    options.role === undefined || (options.nativeId === undefined && options.worker === undefined),
    "conflicting-role-selectors",
  );
  const local =
    options.role ??
    (options.nativeId === undefined && options.worker === undefined
      ? systemGit(context.env)(context.layout.root, [
          "config",
          "--local",
          "--get",
          "--default",
          ":",
          "coordination-kit.role",
        ]).replace(/\n$/, "")
      : ":");
  if (local !== ":" || options.role !== undefined) {
    try {
      return { nativeId: null, role: roleAddress(context, roles).storedRole(local) };
    } catch (error) {
      if (error instanceof UnknownRole) {
        throw new StoreError("role-unregistered");
      }
      throw error;
    }
  }
  try {
    // Existing native selectors remain usable as attribution when no role was selected.
    return resolveCaller(roles, context.env, options);
  } catch (error) {
    if (
      options.nativeId === undefined &&
      options.worker === undefined &&
      error instanceof StoreError &&
      ["caller-unidentified", "caller-unbound", "caller-ambiguous"].includes(error.code)
    ) {
      return undefined;
    }
    throw error;
  }
}

function attributedActor(
  context: StoreServiceContext,
  roles: Registry,
  options: AttributionOptions,
  operator: true,
): Actor;
function attributedActor(
  context: StoreServiceContext,
  roles: Registry,
  options: AttributionOptions,
  operator?: false,
  recordOwner?: () => string | null | undefined,
): RoleActor;
function attributedActor(
  context: StoreServiceContext,
  roles: Registry,
  options: AttributionOptions,
  operator = false,
  recordOwner?: () => string | null | undefined,
): Actor {
  if (context.generation) {
    ensure(options.role === undefined, "native-caller");
    requireLifecycleCaller(context, options);
    return operator
      ? resolveOperator(roles, context.env, options)
      : resolveCaller(roles, context.env, options);
  }
  const actor = workspaceActor(context, roles, options);
  if (actor !== undefined) {
    return actor;
  }
  const names = Object.keys(roles.roles);
  const owner = recordOwner?.();
  ensure(owner !== null, "invalid-actor");
  const role = owner ?? (names.length === 1 ? names[0] : undefined);
  if (role === undefined && operator) {
    return { nativeId: null, role: null };
  }
  ensure(role !== undefined, recordOwner === undefined ? "role-required" : "missing");
  ensure(Object.hasOwn(roles.roles, role), "role-unregistered");
  return { nativeId: null, role };
}

export async function storeQuestionOpen(
  context: StoreServiceContext & { readonly reservedQuestionId?: string },
  options: AttributionOptions,
  request: {
    readonly id?: string;
    readonly message?: string;
    readonly title: string;
    readonly work?: string;
    readonly options?: readonly QuestionOption[];
    readonly dependsOn?: readonly WorkRef[];
  },
): Promise<QuestionOutput> {
  const roles = registry(context);
  const actor = attributedActor(context, roles, options);
  const harness = resolveHarness(roles, actor.role);
  const { dependsOn, ...question } = request;
  const input = {
    ...question,
    harness,
    ...(actor.nativeId !== null && (harness === "codex" || dependsOn !== undefined)
      ? { codex: { dependsOn: dependsOn ?? [], thread: actor.nativeId } }
      : dependsOn === undefined
        ? {}
        : { dependsOn }),
  };
  return withStore(context, (store) => {
    const result = openQuestion(store, actor, input, context.reservedQuestionId);
    return { ...result, question: displayQuestion(context, result.question), schema: 1 };
  });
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

function answerProjection(
  context: AnswerContext,
  options: AttributionOptions,
  id: string,
  step: { readonly request?: AnswerRequest; readonly work?: string; readonly wake: true },
): Promise<AnswerOutput>;
function answerProjection(
  context: AnswerContext,
  options: AttributionOptions,
  id: string,
  step: { readonly request?: AnswerRequest; readonly work?: string; readonly wake: false },
): Promise<AnswerProjectionOutput>;
function answerProjection(
  context: AnswerContext,
  options: AttributionOptions,
  id: string,
  step: { readonly request?: AnswerRequest; readonly work?: string; readonly wake: boolean },
): Promise<AnswerProjectionOutput | AnswerOutput> {
  const roles = registry(context);
  const request = step.request;
  const by = request?.by;
  let storedBy = by;
  if (by !== undefined && by !== "user") {
    try {
      storedBy = roleAddress(context, roles).storedRole(by);
    } catch (error) {
      if (!(error instanceof UnknownRole)) {
        throw error;
      }
    }
  }
  return withStore(context, async (store) => {
    const actor = attributedActor(context, roles, options, false, () => questionOwner(store, id));
    const recorded = recordQuestionAnswer(
      context.hostname,
      store,
      actor,
      id,
      request && storedBy !== undefined ? { ...request, by: storedBy } : request,
    );
    const result =
      step.work === undefined
        ? recorded
        : { ...recorded, question: assignAnswerWork(store, actor, id, step.work).question };
    const work = result.question.answer!.work;
    if (work === null && !step.wake) {
      throw new StoreError("question-work-required");
    }
    const projected =
      work === null || result.question.answer!.projection.status === "store-only"
        ? skippedProjection(result)
        : projectAnswer(store, actor, result, () =>
            mainWorkFile(systemGit(context.env), context.layout, roles, actor.role, work),
          );
    const display = {
      ...projected,
      decision: projected.decision && displayDecision(roleDisplay(context), projected.decision),
      question: displayQuestion(context, projected.question),
    };
    return step.wake ? { ...display, wake: await wakeOwner(context, store, actor.role) } : display;
  });
}

/**
 * Record the explicit answer, then independently attempt its Markdown projection and a wake. An
 * answer with no work item closes the question and waits for `question project --work`.
 */
export function storeQuestionAnswer(
  context: AnswerContext,
  options: AttributionOptions,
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
  options: AttributionOptions,
  id: string,
  work?: string,
  storeOnly = false,
): Promise<AnswerProjectionOutput> {
  if (storeOnly) {
    const roles = registry(context);
    return withStore(context, (store) => {
      const actor = attributedActor(context, roles, options, false, () => questionOwner(store, id));
      const result = keepAnswerInStore(store, actor, id, work);
      return skippedProjection({ ...result, question: displayQuestion(context, result.question) });
    });
  }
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
    (store) => {
      const question = listQuestions(store, { states: ["pending"] }).find((row) => row.id === id);
      return question === undefined ? null : displayQuestion(context, question).role;
    },
    { createMissing: false },
  );
}

export async function storeQuestionCancel(
  context: StoreServiceContext,
  options: AttributionOptions,
  id: string,
  reason: string,
): Promise<QuestionOutput & { readonly wake: OwnerWake }> {
  const roles = registry(context);
  return withStore(context, async (store) => {
    const actor = attributedActor(context, roles, options, false, () => questionOwner(store, id));
    const result = cancelQuestion(store, actor, id, reason);
    return {
      ...result,
      question: displayQuestion(context, result.question),
      schema: 1 as const,
      wake: await wakeOwner(context, store, actor.role),
    };
  });
}

/** CLEANUP (added 2026-11-25): see `closeLegacyQuestion`. */
export async function storeQuestionCloseLegacy(
  context: StoreServiceContext,
  options: AttributionOptions,
  request: { readonly id: string; readonly reason: string; readonly approval: string },
): Promise<QuestionOutput & { readonly approval: string; readonly wake: OwnerWake }> {
  const roles = registry(context);
  return withStore(context, async (store) => {
    const actor = attributedActor(context, roles, options, false, () =>
      questionOwner(store, request.id),
    );
    const result = closeLegacyQuestion(store, actor, request);
    return {
      ...result,
      question: displayQuestion(context, result.question),
      schema: 1 as const,
      wake: await wakeOwner(context, store, actor.role),
    };
  });
}

type PublicRole = (role: string) => string;

function roleDisplay(context: StoreServiceContext): PublicRole {
  const roles = optionalRegistry(context);
  const address = roles && roleAddress(context, roles);
  return (role) => {
    try {
      return address?.publicName(role) ?? role;
    } catch (error) {
      if (error instanceof UnknownRole) {
        return role;
      }
      throw error;
    }
  };
}

export function publicQuestion(row: QuestionView, publicName: PublicRole): QuestionView {
  return {
    ...row,
    role: publicName(row.role),
    ...(row.answer
      ? {
          answer: {
            ...row.answer,
            by: row.answer.by === "user" ? "user" : publicName(row.answer.by),
          },
        }
      : {}),
  };
}

function displayQuestion(context: StoreServiceContext, row: QuestionView): QuestionView {
  return publicQuestion(row, roleDisplay(context));
}

export function publicHold(value: HoldView, publicName: PublicRole): HoldView {
  const role = value.role === null ? null : publicName(value.role);
  const { policy } = value;
  if (!policy) {
    return { ...value, role };
  }
  const displayed = displayPolicyHold(policy, publicName);
  return {
    ...value,
    policy: displayed,
    role,
    scope: displayed.target.kind === "role" ? `role:${displayed.target.role}` : value.scope,
  };
}

function displayHold(context: StoreServiceContext, row: HoldView): HoldView {
  return publicHold(row, roleDisplay(context));
}

function displayDecision(publicName: PublicRole, row: DecisionRow): DecisionRow {
  return {
    ...row,
    by: row.by === "user" ? "user" : publicName(row.by),
    role: publicName(row.role),
  };
}

export async function storeQuestionList(
  context: StoreServiceContext,
  filter: { readonly role?: string; readonly states?: readonly QuestionState[] },
): Promise<{ readonly schema: 1; readonly questions: readonly QuestionView[] }> {
  const publicName = roleDisplay(context);
  return withStore(
    context,
    (store) => ({
      questions: listQuestions(store, roleFilter(context, filter)).map((row) =>
        publicQuestion(row, publicName),
      ),
      schema: 1 as const,
    }),
    { createMissing: false },
  );
}

export async function storeHoldSet(
  context: StoreServiceContext,
  options: AttributionOptions,
  request: { readonly id: string; readonly scope: string; readonly reason: string },
): Promise<HoldOutput> {
  const actor = attributedActor(context, registry(context), options);
  return withStore(context, (store) => {
    const result = setHold(store, actor, request);
    return { ...result, hold: displayHold(context, result.hold), schema: 1 };
  });
}

export async function storeHoldRelease(
  context: StoreServiceContext,
  options: AttributionOptions,
  id: string,
): Promise<HoldOutput & { readonly wake: OwnerWake }> {
  const roles = registry(context);
  return withStore(context, async (store) => {
    const actor = attributedActor(context, roles, options, false, () =>
      regularHoldOwner(store, id),
    );
    const result = releaseHold(store, actor, id);
    return {
      ...result,
      hold: displayHold(context, result.hold),
      schema: 1 as const,
      wake: await wakeOwner(context, store, actor.role),
    };
  });
}

export async function storePolicyHoldSet(
  context: StoreServiceContext,
  options: AttributionOptions,
  request: PolicyHoldInput,
): Promise<HoldOutput> {
  const roles = registry(context);
  const actor = attributedActor(context, roles, options, true);
  const target = policyHoldTarget(request.scope);
  let scope = request.scope;
  if (target.kind === "role") {
    try {
      scope = `role:${roleAddress(context, roles).storedRole(target.role)}`;
    } catch (error) {
      if (context.generation === undefined && error instanceof UnknownRole) {
        throw new StoreError("policy-role-unregistered");
      }
      throw error;
    }
  }
  const storedTarget = policyHoldTarget(scope);
  const { apps, games, kits } = context.layout.config;
  if (storedTarget.kind === "role" && !Object.hasOwn(roles.roles, storedTarget.role)) {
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
  return withStore(context, (store) => {
    const result = setPolicyHold(store, { layout: context.layout, registry: roles }, actor, {
      ...request,
      scope,
    });
    return { ...result, hold: displayHold(context, result.hold), schema: 1 };
  });
}

export async function storePolicyHoldRelease(
  context: StoreServiceContext,
  options: AttributionOptions,
  request: { readonly id: string; readonly approval: string },
): Promise<
  HoldOutput & {
    readonly wakes: readonly (OwnerWake & { readonly role: string })[];
  }
> {
  const roles = registry(context);
  const actor = attributedActor(context, roles, options, true);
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
    const publicName = roleDisplay(context);
    const wakes = await Promise.all(
      targets.map(async (role) => ({
        role: publicName(role),
        ...(await wakeOwner(context, store, role)),
      })),
    );
    return { ...result, hold: displayHold(context, result.hold), schema: 1, wakes };
  });
}

export async function storeHoldList(
  context: StoreServiceContext,
  filter: { readonly role?: string; readonly states?: readonly HoldState[] },
): Promise<{ readonly schema: 1; readonly holds: readonly HoldView[] }> {
  const publicName = roleDisplay(context);
  return withStore(
    context,
    (store) => ({
      holds: listHolds(store, roleFilter(context, filter), context.layout).map((row) =>
        publicHold(row, publicName),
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
  const publicName = roleDisplay(context);
  return withStore(
    context,
    (store) => ({
      decisions: listDecisions(store, roleFilter(context, filter)).map((row) =>
        displayDecision(publicName, row),
      ),
      schema: 1 as const,
    }),
    { createMissing: false },
  );
}
