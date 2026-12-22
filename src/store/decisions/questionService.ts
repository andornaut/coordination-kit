// The question verbs as the CLI runs them: identify the caller from its session
// (or as the operator), apply one owner-checked write, then, when the write may have cleared a
// crew's last wake guard, wake that crew. An answer prints the decision line its work file takes.
import { splitCrewKey } from "../../core/address.ts";
import { sessionNamed } from "../../registry/crews.ts";
import { addressedCrews } from "../addresses.ts";
import { registry, type StoreServiceContext, withStore } from "../context.ts";
import type { Store } from "../db.ts";
import { waitingRows } from "../messages/messages.ts";
import { wakeContext, wakeRecipient, type WakeStatus } from "../messages/wake.ts";
import { identifyCaller, identifySession } from "../sessions/identity.ts";
import { ensure, type WorkItem, type WorkRef } from "../types.ts";
import {
  cancelQuestion,
  listQuestions,
  openQuestion,
  type QuestionOption,
  questionOwner,
  type QuestionState,
  type QuestionView,
  recordQuestionAnswer,
} from "./questions.ts";

/** A decision line of a work file: its number, the question it answers and the line itself. */
export interface FileDecision {
  readonly n: number;
  readonly answers: string | null;
  readonly line: string;
}

/**
 * The answer verb's context: the host name decision text must not contain, and the decision lines
 * of work item `work` of `owner`'s app, or null when its work file cannot be read.
 */
export interface AnswerContext extends StoreServiceContext {
  readonly hostname: string;
  readonly workDecisions: (owner: string, work: string) => readonly FileDecision[] | null;
}

export interface QuestionOutput {
  readonly schema: 1;
  readonly question: QuestionView;
  readonly duplicate: boolean;
}

interface OwnerWake {
  readonly status: WakeStatus;
  /** When a direct wake could not surface the messages, the caller can pull them when safe. */
  readonly inboxPending?: { readonly count: number; readonly command: "msg inbox" };
}

export interface AnswerOutput extends QuestionOutput {
  /**
   * The work file's line that answers the question, else the line to add, numbered one above the
   * file's highest, with `D<n>` when the file cannot be read or has several lines for the question.
   */
  readonly decisionLine: string;
  readonly wake: OwnerWake;
}

/** Wake each session of `crew` that has messages offered to it, as `wakeRecipient` does. */
export async function wakeOwner(
  context: StoreServiceContext,
  store: Store,
  crew: string,
): Promise<OwnerWake> {
  const wake = await wakeRecipient(wakeContext(context, store), crew);
  const deferred = wake.status !== "accepted" && wake.status !== "none";
  const count = deferred ? waitingRows(store, crew, ["sent"]).length : 0;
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
  ensure(splitCrewKey(owner).app === work.app, "work-app-mismatch");
  return work.id;
}

/** Record a question owned by the calling session's crew. */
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
  const crews = registry(context);
  const actor = identifySession(crews, context.env, context.layout);
  const harness = sessionNamed(crews, actor.session)!.harness;
  const { dependsOn, work, ...question } = request;
  const input = {
    ...question,
    ...(work === undefined ? {} : { work: ownedWork(actor.crew, work) }),
    harness,
    ...(dependsOn === undefined ? {} : { dependsOn }),
    ...(harness === "codex" ? { codex: { thread: actor.conversation } } : {}),
  };
  return withStore(context, (store) => ({
    ...openQuestion(store, actor, input, context.reservedQuestionId),
    schema: 1,
  }));
}

/**
 * `question answer`: record the answer, or repeat a recorded one, then wake the question's owner.
 * The work item defaults to the question's and must belong to the owner's app.
 */
export function storeQuestionAnswer(
  context: AnswerContext,
  id: string,
  request: { readonly text: string; readonly by?: string; readonly work?: WorkItem },
): Promise<AnswerOutput> {
  const actor = identifyCaller(registry(context), context.env, context.layout);
  return withStore(context, async (store) => {
    // An unknown question is refused by the answer itself.
    const owner = questionOwner(store, id);
    const { work, ...answer } = request;
    const result = recordQuestionAnswer(context.hostname, store, actor, id, {
      ...answer,
      ...(work === undefined ? {} : { work: owner === null ? work.id : ownedWork(owner, work) }),
    });
    const { at, by, text, work: item } = result.question.answer!;
    const decisions = item === null ? null : context.workDecisions(result.question.crew, item);
    const own = decisions?.filter(({ answers }) => answers === id) ?? [];
    const n =
      decisions === null || own.length > 1
        ? "<n>"
        : Math.max(0, ...decisions.map((decision) => decision.n)) + 1;
    return {
      ...result,
      decisionLine:
        own.length === 1
          ? own[0]!.line
          : `- D${n} (${by}, ${at.slice(0, 10)}; answers ${id}): ${text}`,
      schema: 1,
      wake: await wakeOwner(context, store, result.question.crew),
    };
  });
}

/** The owning crew of a question still pending in the store, or null; for refusal guidance. */
export async function storePendingQuestionOwner(
  context: StoreServiceContext,
  id: string,
): Promise<string | null> {
  return withStore(
    context,
    (store) =>
      listQuestions(store, { states: ["pending"] }).find((row) => row.id === id)?.crew ?? null,
    { existingOnly: true },
  );
}

/** Cancel a pending question, then wake its owner crew. */
export async function storeQuestionCancel(
  context: StoreServiceContext,
  id: string,
  reason: string,
): Promise<QuestionOutput & { readonly wake: OwnerWake }> {
  const actor = identifyCaller(registry(context), context.env, context.layout);
  return withStore(context, async (store) => {
    const result = cancelQuestion(store, actor, id, reason);
    return {
      ...result,
      schema: 1 as const,
      wake: await wakeOwner(context, store, result.question.crew),
    };
  });
}

/** Configured crew keys the list selectors name, or every crew without one. */
function selection(context: StoreServiceContext, addresses: readonly string[]) {
  return addresses.length === 0
    ? {}
    : { crews: addressedCrews(context.layout, addresses, "address-unknown") };
}

/** Questions in opening order, optionally owned by the addressed crews. */
export async function storeQuestionList(
  context: StoreServiceContext,
  filter: { readonly addresses: readonly string[]; readonly states?: readonly QuestionState[] },
): Promise<{ readonly schema: 1; readonly questions: readonly QuestionView[] }> {
  const crews = selection(context, filter.addresses);
  return withStore(
    context,
    (store) => ({
      questions: listQuestions(store, {
        ...crews,
        ...(filter.states === undefined ? {} : { states: filter.states }),
      }),
      schema: 1 as const,
    }),
    { existingOnly: true },
  );
}
