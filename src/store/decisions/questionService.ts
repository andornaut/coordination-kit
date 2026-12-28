// The question verbs as the CLI runs them: identify the caller from its session
// (or as the operator), apply one owner-checked write, then, when the write may have cleared a
// role's last wake guard, wake that role. An answer prints the decision line its work file takes.
import { splitAddress } from "../../core/address.ts";
import { sessionNamed } from "../../registry/sessions.ts";
import { selectedRoles } from "../addresses.ts";
import { registry, type StoreServiceContext, withStore } from "../context.ts";
import type { Store } from "../db.ts";
import { sendMessage } from "../messages/messages.ts";
import { derivedId } from "../messages/notices.ts";
import { type OwnerWake, wakeOwner } from "../messages/service.ts";
import { identifyCaller, identifySession } from "../sessions/identity.ts";
import { type Actor, ensure, type WorkItem } from "../types.ts";
import {
  cancelQuestion,
  listQuestions,
  openQuestion,
  questionOwner,
  type QuestionState,
  type QuestionView,
  recordQuestionAnswer,
} from "./questions.ts";

/** A decision line of a work file: its number, the question it answers and the line itself. */
interface FileDecision {
  readonly n: number;
  readonly answers: string | null;
  readonly line: string;
}

/**
 * The answer verb's context: the host name decision text must not contain, and the decision lines
 * of work item `work` of `owner`'s project, or null when its work file cannot be read.
 */
export interface AnswerContext extends StoreServiceContext {
  readonly hostname: string;
  readonly workDecisions: (owner: string, work: string) => readonly FileDecision[] | null;
}

export interface QuestionOutput {
  readonly schema: 2;
  readonly question: QuestionView;
  readonly duplicate: boolean;
}

export interface AnswerOutput extends QuestionOutput {
  /**
   * The work file's line that answers the question, else the line to add, numbered one above the
   * file's highest, with `D<n>` when the file cannot be read or has several lines for the question.
   */
  readonly decisionLine: string;
  readonly wake: OwnerWake;
}

/**
 * The work ID of `work` for a question owned by `owner`: a question's work item, and the work
 * file its decision lines go to, belong to the owner's project. Another project's item is
 * `work-project-mismatch`.
 */
function ownedWork(owner: string, work: WorkItem): string {
  ensure(splitAddress(owner).project === work.project, "work-project-mismatch");
  return work.id;
}

/** Record a question owned by the calling session's role. */
export async function storeQuestionOpen(
  context: StoreServiceContext,
  request: {
    readonly id?: string;
    readonly title: string;
    readonly work?: WorkItem;
    readonly options?: readonly string[];
  },
): Promise<QuestionOutput> {
  const registered = registry(context);
  const actor = identifySession(registered, context.env, context.layout);
  const harness = sessionNamed(registered, actor.session)!.harness;
  const { work, ...question } = request;
  const input = {
    ...question,
    ...(work === undefined ? {} : { work: ownedWork(actor.address, work) }),
    harness,
  };
  return withStore(context, (store) => ({
    ...openQuestion(store, actor, input),
    schema: 2,
  }));
}

/** Tell the session that asked QUESTION its answer, unless it is the one that recorded it. */
function tellAsker(
  store: Store,
  actor: Actor,
  { address, answer, id, session, title }: QuestionView,
): void {
  if (session !== null && "session" in actor && actor.session === session) {
    return;
  }
  sendMessage(store, actor, {
    body:
      `The user answered your question ${id}.\nQuestion: ${title}\nAnswer: ${answer!.text}\n${
        answer!.work === null
          ? ""
          : `Add the decision line to the work file of ${answer!.work}, with "answers ${id}".\n`
      }`,
    id: derivedId("question-answer", id),
    to: address,
    ...(session === null ? {} : { session }),
  });
}

/**
 * `question answer`: record the answer, or repeat a recorded one, then wake the question's owner.
 * A session that did not record the answer itself gets it as a message.
 * The work item defaults to the question's and must belong to the owner's project.
 */
export function storeQuestionAnswer(
  context: AnswerContext,
  id: string,
  request: { readonly text: string; readonly work?: WorkItem },
): Promise<AnswerOutput> {
  const actor = identifyCaller(registry(context), context.env, context.layout);
  return withStore(context, async (store) => {
    // An unknown question is refused by the answer itself.
    const owner = questionOwner(store, id);
    const { work, ...answer } = request;
    const result = store.transaction(() => {
      const recorded = recordQuestionAnswer(context.hostname, store, actor, id, {
        ...answer,
        ...(work === undefined ? {} : { work: owner === null ? work.id : ownedWork(owner, work) }),
      });
      if (!recorded.duplicate) {
        tellAsker(store, actor, recorded.question);
      }
      return recorded;
    });
    const { at, by, text, work: item } = result.question.answer!;
    const decisions = item === null ? null : context.workDecisions(result.question.address, item);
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
      schema: 2,
      wake: await wakeOwner(context, store, result.question.address),
    };
  });
}

/** Whether a question is still pending in the store. */
export async function storeQuestionPending(
  context: StoreServiceContext,
  id: string,
): Promise<boolean> {
  return withStore(
    context,
    (store) => listQuestions(store, { states: ["pending"] }).some((row) => row.id === id),
    { existingOnly: true },
  );
}

/** Cancel a pending question, then wake its owner role. */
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
      schema: 2 as const,
      wake: await wakeOwner(context, store, result.question.address),
    };
  });
}

/** Configured addresses the list selectors name, or every role without one. */
function selection(context: StoreServiceContext, addresses: readonly string[]) {
  return addresses.length === 0
    ? {}
    : { roles: selectedRoles(context.layout, addresses, "address-unknown") };
}

/** Questions in opening order, optionally owned by the addressed roles. */
export async function storeQuestionList(
  context: StoreServiceContext,
  filter: { readonly addresses: readonly string[]; readonly states?: readonly QuestionState[] },
): Promise<{ readonly schema: 2; readonly questions: readonly QuestionView[] }> {
  const selected = selection(context, filter.addresses);
  return withStore(
    context,
    (store) => ({
      questions: listQuestions(store, {
        ...selected,
        ...(filter.states === undefined ? {} : { states: filter.states }),
      }),
      schema: 2 as const,
    }),
    { existingOnly: true },
  );
}
