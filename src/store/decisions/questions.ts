// Questions, holds and decisions over the store. A question is a pending prompt owned by one role;
// answering it closes it and records the exact answer, which becomes a typed decision once a work
// item is linked. A hold is owned by the caller that set it, holds a role, every role of an app or a
// work item, and only its owner (or the operator) releases it. Every writer trusts its `actor`:
// the CLI resolves it from the session binding first, and these functions refuse any other owner's
// record unless the caller is the operator.
import { SLUG_PATTERN, splitRoleKey } from "../../core/address.ts";
import type { Harness } from "../../registry/schema.ts";
import type { Store } from "../db.ts";
import { collectedMessage } from "../messages/collection.ts";
import type { Cell, ProjectionRow } from "../projectionIndex.ts";
import { handoffHoldId } from "../projections/handoffs.ts";
import { secretShape } from "../secrets.ts";
import { isOperator } from "../sessions/identity.ts";
import {
  type Actor,
  type CodexQuestionInput,
  ensure,
  type Json,
  ROLE,
  type WakeGuard,
  type WorkRef,
} from "../types.ts";
import { WORK_ID } from "../work-records/work.ts";
import {
  type CodexQuestion,
  normalizeCodexQuestion,
  normalizeQuestionDependencies,
  readCodexQuestion,
  readQuestionDependencies,
} from "./codexQuestions.ts";

export type HoldState = "active" | "released";
export const HOLD_STATES: readonly HoldState[] = ["active", "released"];

export interface HoldView {
  readonly id: string;
  /** The owner; null for an imported hold whose ledger names no registered owner. */
  readonly role: string | null;
  /**
   * `role` (the owner itself), `role:<ROLE>` (another role), `app:<APP>` (every role of the app),
   * `work:<APP>:<WORK_ID>`, or the historical `work:<id>`. An imported hold is `work:` and its `<repository>:<id>`
   * items joined by `,`; a replayed policy hold on work is `work:<repository>:<id>`.
   */
  readonly scope: string;
  /** `approval-ledger` for an imported hold, `user-policy` for a replayed policy hold, else null. */
  readonly source: string | null;
  readonly reason: string;
  readonly state: HoldState;
  readonly setAt: string;
  readonly releasedAt: string | null;
}

/**
 * Question and hold IDs: role-scoped `q-<role>-<n>` when generated, else lower-case letters, digits
 * and `-`, so a decision line's `answers` names any question.
 */
export const RECORD_ID = /^[a-z0-9][a-z0-9-]{0,127}$/;
/** A hold ID as `hold release` accepts it, including imported `approval-ledger:<id>` holds. */
const HOLD_REF = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const DECISION_REF = /^D([1-9][0-9]{0,5})$/;
const BY = ROLE;
const HOME_PATH = /\/(?:home|Users)\/[A-Za-z0-9._-]+|(?<![\w.-])\/root(?=\/)/;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const MAX_OPTIONS = 8;

export type QuestionState = "pending" | "answered" | "cancelled";
export const QUESTION_STATES: readonly QuestionState[] = ["pending", "answered", "cancelled"];

export interface QuestionOption {
  readonly label: string;
  readonly description?: string;
}

export interface QuestionView {
  readonly message?: { readonly id: string; readonly bodySha256: string };
  readonly id: string;
  readonly role: string;
  readonly title: string;
  readonly work: string | null;
  readonly options: readonly QuestionOption[] | null;
  readonly state: QuestionState;
  readonly openedAt: string;
  readonly closedAt: string | null;
  /** The decision that answered it. */
  readonly decision: string | null;
  /** The cancellation reason. */
  readonly reason: string | null;
  /** Durable answer and the latest Markdown projection outcome, when tracked. */
  readonly answer?: RecordedAnswer;
  readonly codex?: CodexQuestion;
  readonly dependsOn?: readonly WorkRef[];
}

/** A typed decision record, the store mirror of a work file's `- D<n> (...)` line. */
export interface DecisionRow {
  /** `<work>/D<n>`. */
  readonly id: string;
  readonly work: string;
  readonly question: string;
  readonly by: string;
  readonly at: string;
  /** The role whose binding recorded it: the question's owner. */
  readonly role: string;
  /** `<work>/D<k>`, or null. */
  readonly supersedes: string | null;
  readonly text: string;
}

export interface RecordedAnswer {
  readonly at: string;
  readonly by: string;
  readonly supersedes: string | null;
  readonly text: string;
  /** The work item it projects into; null until `question link --work` supplies one. */
  readonly work: string | null;
  readonly projection: {
    readonly status: "pending" | "failed" | "applied" | "store-only";
    readonly reason: string | null;
  };
}

type Row = ProjectionRow;
type Reader = Pick<Store, "index">;

function ownerOf(actor: Actor): string {
  ensure(actor.role !== null && ROLE.test(actor.role), "invalid-actor");
  return actor.role;
}

/** A role key as it appears in a generated `q-` or `h-` record ID. */
function idPart(role: string): string {
  return role.replaceAll(/[/_]/g, "-");
}

/** The next free `<prefix><n>` in `table`, skipping `reservedId`. */
function nextRecordId(store: Reader, table: string, prefix: string, reservedId?: string): string {
  let max = 0;
  for (const row of store.index.rows(table)) {
    const id = row.id as string;
    const rest = id.startsWith(prefix) ? id.slice(prefix.length) : "";
    if (/^[1-9][0-9]*$/.test(rest)) {
      max = Math.max(max, Number(rest));
    }
  }
  const id = `${prefix}${max + 1}`;
  return id === reservedId ? `${prefix}${max + 2}` : id;
}

/** One line of private store text: a title, reason or option. */
function storeText(value: string, max: number, code: string): string {
  ensure(
    typeof value === "string" &&
      value.trim() !== "" &&
      value.length <= max &&
      !/[\r\n]/.test(value),
    code,
  );
  ensure(secretShape(value) === null, "secret-shaped-body");
  return value;
}

/**
 * Decision text goes into a public work file: one line with no secret shape, home-directory path,
 * UUID or `hostname`, this machine's host name as the caller read it; the host name is never
 * stored.
 */
export function publicText(hostname: string, value: string): string {
  storeText(value, 1000, "invalid-text");
  const host = hostname.toLowerCase();
  ensure(
    !HOME_PATH.test(value) &&
      !UUID.test(value) &&
      (host.length < 3 || !value.toLowerCase().includes(host)),
    "text-not-public",
  );
  return value;
}

function withAnswer(store: Reader, row: Row): Row {
  const answer = store.index.get("question_answers", [row.id!]);
  return answer === undefined
    ? row
    : {
        ...row,
        answer_at: answer.at!,
        answer_by: answer.by!,
        answer_reason: answer.reason!,
        answer_status: answer.status!,
        answer_supersedes: answer.supersedes!,
        answer_text: answer.text!,
        answer_work: answer.work!,
      };
}

function questionRow(store: Reader, id: string): Row | undefined {
  const row = store.index.get("questions", [id]);
  return row === undefined ? undefined : withAnswer(store, row);
}

function recordedAnswer(row: Row): RecordedAnswer | undefined {
  if (row.answer_at == null) {
    return undefined;
  }
  return {
    at: row.answer_at as string,
    by: row.answer_by as string,
    projection: {
      reason: row.answer_reason as string | null,
      status: row.answer_status as RecordedAnswer["projection"]["status"],
    },
    supersedes: row.answer_supersedes as string | null,
    text: row.answer_text as string,
    work: (row.answer_work as string | null) ?? null,
  };
}

function parseOptions(value: Cell | undefined): QuestionOption[] | null {
  return value == null ? null : (JSON.parse(value as string) as QuestionOption[]);
}

function messageLink(row: Row): QuestionView["message"] {
  return typeof row.message === "string"
    ? (JSON.parse(row.message) as QuestionView["message"])
    : undefined;
}

/**
 * A citation proves the recipient's question recorded the user's reply, answered by the
 * recipient or the operator. Its text determines permitted scope.
 */
export function requireMessageAnswer(
  store: Store,
  recipient: string,
  questionId: string,
  original: NonNullable<QuestionView["message"]>,
): void {
  const question = store.index.get("questions", [questionId]);
  const link = question && messageLink(question);
  ensure(
    question?.role === recipient &&
      link?.id === original.id &&
      link.bodySha256 === original.bodySha256,
    "message-question-mismatch",
  );
  const opening = store.event(`question.opened:${questionId}`);
  const answer = store.event(`question.answer-recorded:${questionId}`);
  ensure(
    question.state === "answered" &&
      opening?.kind === "question.opened" &&
      opening.actor.role === recipient &&
      opening.seq === question.opened_seq &&
      answer?.kind === "question.answer-recorded" &&
      answer.seq > opening.seq &&
      (answer.actor.role === recipient || isOperator(answer.actor)) &&
      answer.payload.id === questionId &&
      answer.payload.by === "user" &&
      typeof answer.payload.text === "string" &&
      answer.payload.text.trim() !== "",
    "message-question-user-answer-required",
  );
}

function questionView(store: Reader, row: Row): QuestionView {
  const nullable = (key: string) => (row[key] as string | null) ?? null;
  const message = messageLink(row);
  const answer = recordedAnswer(row);
  const codex = readCodexQuestion(store, row.id as string);
  const dependencies =
    typeof row.dependencies === "string"
      ? readQuestionDependencies(store, row.id as string)
      : undefined;
  return {
    ...(message === undefined ? {} : { message }),
    ...(dependencies === undefined ? {} : { dependsOn: dependencies }),
    ...(answer === undefined ? {} : { answer }),
    closedAt: nullable("closed_at"),
    ...(codex === undefined ? {} : { codex }),
    decision: nullable("decision"),
    id: row.id as string,
    openedAt: row.opened_at as string,
    options: parseOptions(row.options),
    reason: nullable("reason"),
    role: row.role as string,
    state: row.state as QuestionState,
    title: row.title as string,
    work: nullable("work"),
  };
}

/** Options as a structured prompt shows them: 1 to 8, each a label and an optional description. */
export function normalizeOptions(raw: unknown): QuestionOption[] {
  ensure(Array.isArray(raw) && raw.length >= 1 && raw.length <= MAX_OPTIONS, "invalid-options");
  return raw.map((item: unknown) => {
    if (typeof item === "string") {
      return { label: storeText(item, 200, "invalid-options") };
    }
    ensure(typeof item === "object" && item !== null && !Array.isArray(item), "invalid-options");
    const { description, label, ...rest } = item as Record<string, unknown>;
    ensure(Object.keys(rest).length === 0 && typeof label === "string", "invalid-options");
    ensure(description === undefined || typeof description === "string", "invalid-options");
    return {
      label: storeText(label, 200, "invalid-options"),
      ...(description === undefined
        ? {}
        : { description: storeText(description, 1000, "invalid-options") }),
    };
  });
}

/** A comparable form of an option list; the stored copy has its keys sorted. */
function optionsKey(options: readonly QuestionOption[] | null): string {
  return JSON.stringify(
    options?.map((option) => [option.label, option.description ?? null]) ?? null,
  );
}

/** The next role-scoped ID, `q-<role>-<n>`, with `/` and `_` in the role key written as `-`. */
function nextQuestionId(store: Store, role: string, reservedId?: string): string {
  return nextRecordId(store, "questions", `q-${idPart(role)}-`, reservedId);
}

export interface OpenInput {
  readonly message?: string;
  readonly codex?: CodexQuestionInput;
  readonly dependsOn?: readonly WorkRef[];
  /** The opener's effective harness, recorded on the event. */
  readonly harness?: Harness;
  readonly id?: string;
  readonly title: string;
  readonly work?: string;
  readonly options?: readonly QuestionOption[];
}

export interface QuestionResult {
  readonly question: QuestionView;
  /** The same open, answer or cancel was already recorded; nothing was written. */
  readonly duplicate: boolean;
}

/**
 * Record a pending prompt owned by the caller's role. Without `id` it gets the next role-scoped
 * ID. Reopening an ID with identical owner, message, title, work and options is a no-op; any other reuse is
 * `id-conflict`. The native prompt itself is never touched.
 */
export function openQuestion(
  store: Store,
  actor: Actor,
  input: OpenInput,
  reservedId?: string,
): QuestionResult {
  const role = ownerOf(actor);
  ensure(input.id === undefined || RECORD_ID.test(input.id), "invalid-id");
  ensure(input.id === undefined || input.id !== reservedId, "question-id-reserved");
  ensure(input.work === undefined || WORK_ID.test(input.work), "invalid-work");
  ensure(
    input.codex === undefined || input.dependsOn === undefined,
    "invalid-question-dependencies",
  );
  const codex = input.codex === undefined ? undefined : normalizeCodexQuestion(actor, input.codex);
  const dependsOn =
    input.dependsOn === undefined ? undefined : normalizeQuestionDependencies(input.dependsOn);
  const nativePrompt = input.harness !== undefined || codex !== undefined;
  const title = nativePrompt ? input.title : storeText(input.title, 500, "invalid-title");
  if (nativePrompt) {
    ensure(
      title.trim() !== "" &&
        title.isWellFormed() &&
        Buffer.byteLength(title, "utf8") <= 4096 &&
        !/[\r\0]/.test(title),
      "invalid-title",
    );
    ensure(secretShape(title) === null, "secret-shaped-body");
  }
  const options = input.options === undefined ? null : normalizeOptions(input.options);
  return store.transaction(() => {
    const id = input.id ?? nextQuestionId(store, role, reservedId);
    const existing = questionRow(store, id);
    if (existing !== undefined) {
      const prior = readQuestionDependencies(store, id);
      ensure(
        existing.role === role &&
          messageLink(existing)?.id === input.message &&
          JSON.stringify(prior ?? []) === JSON.stringify(dependsOn ?? codex?.dependsOn ?? []) &&
          existing.title === title &&
          ((existing.work as string | null) ?? null) === (input.work ?? null) &&
          optionsKey(parseOptions(existing.options)) === optionsKey(options),
        "id-conflict",
      );
      return { duplicate: true, question: questionView(store, existing) };
    }
    store.append({
      actor,
      key: `question.opened:${id}`,
      kind: "question.opened",
      payload: {
        ...(codex === undefined ? {} : { codex: codex as unknown as Json }),
        ...(dependsOn === undefined ? {} : { dependsOn: dependsOn.map((ref) => ({ ...ref })) }),
        ...(input.message === undefined
          ? {}
          : { message: collectedMessage(store, role, input.message) }),
        ...(input.harness === undefined ? {} : { harness: input.harness }),
        id,
        options: options as unknown as Json,
        role,
        title,
        work: input.work ?? null,
      },
    });
    return { duplicate: false, question: questionView(store, questionRow(store, id)!) };
  });
}

/** The role that owns a question, or null when there is none. */
export function questionOwner(store: Reader, id: string): string | null {
  const row = store.index.get("questions", [id]);
  return typeof row?.role === "string" ? row.role : null;
}

/** The caller's own question, or any question for the operator; else `missing` or `not-owner`. */
function ownQuestion(store: Store, actor: Actor, id: string): Row {
  const role = ownerOf(actor);
  ensure(RECORD_ID.test(id), "invalid-id");
  const row = questionRow(store, id);
  ensure(row !== undefined, "missing");
  ensure(row.role === role || isOperator(actor), "not-owner");
  return row;
}

function decisionRow(row: Row): DecisionRow {
  return {
    at: row.at as string,
    by: row.by as string,
    id: row.id as string,
    question: row.question as string,
    role: row.role as string,
    supersedes: (row.supersedes as string | null) ?? null,
    text: row.text as string,
    work: row.work as string,
  };
}

export interface AnswerInput {
  readonly work: string;
  readonly text: string;
  /** `user` unless another decider is named. */
  readonly by?: string;
  /** `D<k>` of the same work item. */
  readonly supersedes?: string;
  /** Decision numbers the work file already uses; the new one takes the next free number. */
  readonly fileNumbers?: readonly number[];
}

/**
 * An owned question's recorded work can supply the answer's target. Without either, the answer
 * is recorded with no work and is numbered once `question project --work` supplies one.
 */
export type AnswerRequest = Omit<AnswerInput, "work"> & { readonly work?: string };

export interface AnswerResult extends QuestionResult {
  readonly decision: DecisionRow;
  /** The decision's number in its work item. */
  readonly n: number;
}

type AnswerDetails = Pick<RecordedAnswer, "by" | "supersedes" | "text" | "work">;
/** An answer with its work item, ready for numbering. */
type LinkedAnswer = AnswerDetails & { readonly work: string };

function validatedAnswer(
  hostname: string,
  input: Omit<AnswerInput, "work"> & { readonly work: string | null },
): AnswerDetails {
  ensure(input.work === null || WORK_ID.test(input.work), "invalid-work");
  const decisionText = publicText(hostname, input.text);
  const by = input.by ?? "user";
  ensure(BY.test(by), "invalid-by");
  const ref = input.supersedes === undefined ? null : DECISION_REF.exec(input.supersedes);
  ensure(input.supersedes === undefined || ref !== null, "invalid-supersedes");
  // A superseded decision is numbered within one work item, so it needs that item.
  ensure(ref === null || input.work !== null, "question-work-required");
  return {
    by,
    supersedes: ref === null ? null : `${input.work}/D${ref[1]}`,
    text: decisionText,
    work: input.work,
  };
}

function linkedAnswer(hostname: string, input: AnswerInput): LinkedAnswer {
  ensure(WORK_ID.test(input.work), "invalid-work");
  return validatedAnswer(hostname, input) as LinkedAnswer;
}

/** The same answer; a recorded answer without work matches a repeat that now names one. */
function matchesAnswer(recorded: AnswerDetails | undefined, answer: AnswerDetails): boolean {
  return (
    recorded !== undefined &&
    (recorded.work === answer.work || recorded.work === null) &&
    recorded.text === answer.text &&
    recorded.by === answer.by &&
    recorded.supersedes === answer.supersedes
  );
}

function linkedDecision(store: Store, question: Row): Row | undefined {
  return question.decision == null ? undefined : store.index.get("decisions", [question.decision]);
}

/** Explicit answers to native prompts come from the user. Leave older unscoped records readable. */
function validatePromptRespondent(store: Store, row: Row, by: string): void {
  if (row.state !== "pending" || by === "user") {
    return;
  }
  const opening = store.eventAt(Number(row.opened_seq));
  const harness = opening?.payload.harness;
  ensure(
    harness !== "claude" &&
      harness !== "codex" &&
      readCodexQuestion(store, row.id as string) === undefined,
    "invalid-by",
  );
}

/** Return the caller's numbered decision when it has already been allocated. */
export function getQuestionDecision(store: Store, actor: Actor, id: string): DecisionRow | null {
  const row = linkedDecision(store, ownQuestion(store, actor, id));
  return row === undefined ? null : decisionRow(row);
}

/** Link a recorded answer that has no work item to `work`, in a `question.answer-work` event. */
function appendAnswerWork(store: Store, actor: Actor, id: string, work: string): void {
  store.append({
    actor,
    key: `question.answer-work:${id}`,
    kind: "question.answer-work",
    payload: { id, work },
  });
}

/**
 * Record the exact answer independently of numbering and filesystem access, or verify a retry.
 * The owning role answers from any binding; native evidence never gates it. Without a work ID
 * from the request, the question or an earlier answer, the answer is recorded with no work and
 * still closes the question. Repeating that answer with a work ID links it to that item.
 */
export function recordQuestionAnswer(
  hostname: string,
  store: Store,
  actor: Actor,
  id: string,
  input?: AnswerRequest,
): QuestionResult {
  return store.transaction(() => {
    const row = ownQuestion(store, actor, id);
    const existing = recordedAnswer(row);
    const legacy = linkedDecision(store, row);
    const previous = existing ?? (legacy === undefined ? undefined : decisionRow(legacy));
    if (input === undefined) {
      ensure(previous !== undefined, "question-unanswered");
    }
    const work = input?.work ?? (row.work as string | null) ?? previous?.work ?? null;
    const answer = input === undefined ? previous! : validatedAnswer(hostname, { ...input, work });
    ensure(row.work == null || row.work === answer.work, "work-mismatch");
    const duplicate = row.state !== "pending";
    ensure(!duplicate || previous?.work == null || previous.work === answer.work, "work-mismatch");
    ensure(!duplicate || matchesAnswer(previous, answer), "already-closed");
    if (existing !== undefined) {
      if (existing.work === null && answer.work !== null) {
        appendAnswerWork(store, actor, id, answer.work);
      }
    } else {
      validatePromptRespondent(store, row, answer.by);
      store.append({
        actor,
        key: `question.answer-recorded:${id}`,
        kind: "question.answer-recorded",
        payload: {
          ...(previous === undefined ? {} : { answeredAt: previous.at }),
          by: answer.by,
          id,
          supersedes: answer.supersedes,
          text: answer.text,
          work: answer.work,
        },
      });
    }
    return { duplicate, question: questionView(store, questionRow(store, id)!) };
  });
}

/**
 * Supply the work item for the caller's recorded answer. Repeating the same work ID is a no-op
 * (`duplicate: true`); another ID once the answer has one is `work-mismatch`.
 */
export function assignAnswerWork(
  store: Store,
  actor: Actor,
  id: string,
  work: string,
): QuestionResult {
  ensure(WORK_ID.test(work), "invalid-work");
  return store.transaction(() => {
    const row = ownQuestion(store, actor, id);
    const receipt = recordedAnswer(row);
    ensure(receipt !== undefined, "question-unanswered");
    if (receipt.work !== null) {
      ensure(receipt.work === work, "work-mismatch");
      return { duplicate: true, question: questionView(store, row) };
    }
    appendAnswerWork(store, actor, id, work);
    return { duplicate: false, question: questionView(store, questionRow(store, id)!) };
  });
}

function numberDecision(
  store: Store,
  actor: Actor,
  id: string,
  answer: LinkedAnswer,
  fileNumbers: readonly number[],
): AnswerResult {
  const row = ownQuestion(store, actor, id);
  validatePromptRespondent(store, row, answer.by);
  ensure(row.work == null || row.work === answer.work, "work-mismatch");
  const receipt = recordedAnswer(row);
  ensure(receipt?.projection.status !== "store-only", "question-store-only");
  const recorded = linkedDecision(store, row);
  if (recorded !== undefined) {
    const decision = decisionRow(recorded);
    ensure(matchesAnswer(decision, answer), "already-closed");
    return { decision, duplicate: true, n: Number(recorded.n), question: questionView(store, row) };
  }
  ensure(row.state === "pending" || matchesAnswer(receipt, answer), "already-closed");
  // Answers join their work item's numbering order when their work is recorded.
  const workSeq = (item: Row | undefined) => Number(item?.work_seq ?? item?.seq ?? Infinity);
  const answerSeq = workSeq(store.index.get("question_answers", [id]));
  const predecessor = store.index.rows("question_answers").some((item) => {
    if (item.status === "store-only" || item.work !== answer.work || workSeq(item) >= answerSeq) {
      return false;
    }
    const question = store.index.get("questions", [item.id!]);
    return question !== undefined && question.decision == null;
  });
  ensure(!predecessor, "decision-predecessor-pending");
  const stored = store.index
    .rows("decisions")
    .filter((item) => item.work === answer.work)
    .map((item) => Number(item.n));
  const known = new Set([...stored, ...fileNumbers]);
  const superseded = answer.supersedes?.split("/D").at(-1);
  ensure(superseded === undefined || known.has(Number(superseded)), "invalid-supersedes");
  const n = Math.max(0, ...known) + 1;
  ensure(n <= 999999, "decision-numbers-exhausted");
  store.append({
    actor,
    key: `question.answered:${id}`,
    kind: "question.answered",
    payload: {
      ...(receipt === undefined ? {} : { answeredAt: receipt.at }),
      by: answer.by,
      id,
      n,
      role: row.role as string,
      supersedes: answer.supersedes,
      text: answer.text,
      work: answer.work,
    },
  });
  const updated = questionRow(store, id)!;
  return {
    decision: decisionRow(linkedDecision(store, updated)!),
    duplicate: false,
    n,
    question: questionView(store, updated),
  };
}

/** Answer directly when decision numbering is already available to the store caller. */
export function answerQuestion(
  hostname: string,
  store: Store,
  actor: Actor,
  id: string,
  input: AnswerInput,
): AnswerResult {
  const answer = linkedAnswer(hostname, input);
  return store.transaction(() => numberDecision(store, actor, id, answer, input.fileNumbers ?? []));
}

/** Allocate or retrieve a numbered decision for a durable answer under the store write lock. */
export function numberRecordedAnswer(
  store: Store,
  actor: Actor,
  id: string,
  fileNumbers: readonly number[],
): AnswerResult {
  return store.transaction(() => {
    const receipt = recordedAnswer(ownQuestion(store, actor, id));
    ensure(receipt !== undefined, "question-unanswered");
    const { work } = receipt;
    ensure(work !== null, "question-work-required");
    return numberDecision(store, actor, id, { ...receipt, work }, fileNumbers);
  });
}

/** A terminal alternative to numbering. Never create or relink a receipt here. */
export function keepAnswerInStore(
  store: Store,
  actor: Actor,
  id: string,
  work?: string,
): QuestionResult {
  ensure(work === undefined || WORK_ID.test(work), "invalid-work");
  return store.transaction(() => {
    const row = ownQuestion(store, actor, id);
    ensure(row.decision == null, "question-already-numbered");
    const receipt = recordedAnswer(row);
    ensure(row.state === "answered" && receipt !== undefined, "question-unanswered");
    ensure(receipt.work !== null, "question-work-required");
    ensure(work === undefined || work === receipt.work, "work-mismatch");
    const duplicate = receipt.projection.status === "store-only";
    if (!duplicate) {
      // Reserve the mutually exclusive numbering key. Older allocators ignore status,
      // but cannot append question.answered under an occupied key.
      store.append({
        actor,
        key: `question.answered:${id}`,
        kind: "question.projection",
        payload: { id, reason: null, status: "store-only" },
      });
    }
    return { duplicate, question: questionView(store, questionRow(store, id)!) };
  });
}

/** Record a changed projection outcome; repeated identical observations are no-ops. */
export function recordQuestionProjection(
  store: Store,
  actor: Actor,
  id: string,
  projection: RecordedAnswer["projection"],
): QuestionView {
  return store.transaction(() => {
    const row = ownQuestion(store, actor, id);
    const receipt = recordedAnswer(row);
    ensure(receipt !== undefined, "question-unanswered");
    ensure(
      projection.status !== "store-only" && receipt.projection.status !== "store-only",
      "question-store-only",
    );
    if (
      receipt.projection.status !== projection.status ||
      receipt.projection.reason !== projection.reason
    ) {
      store.append({
        actor,
        key: `question.projection:${id}:${store.head().seq + 1}`,
        kind: "question.projection",
        payload: { id, ...projection },
      });
    }
    return questionView(store, questionRow(store, id)!);
  });
}

/**
 * Cancel the caller's own pending question with a reason. The owning role cancels from any
 * binding.
 */
export function cancelQuestion(
  store: Store,
  actor: Actor,
  id: string,
  reason: string,
): QuestionResult {
  const why = storeText(reason, 1000, "invalid-reason");
  return store.transaction(() => {
    const row = ownQuestion(store, actor, id);
    if (row.state !== "pending") {
      ensure(row.state === "cancelled" && row.reason === why, "already-closed");
      return { duplicate: true, question: questionView(store, row) };
    }
    store.append({
      actor,
      key: `question.cancelled:${id}`,
      kind: "question.cancelled",
      payload: { id, reason: why },
    });
    return { duplicate: false, question: questionView(store, questionRow(store, id)!) };
  });
}

/** Questions in opening order, optionally of one owner or of `roles`, in the given states. */
export function listQuestions(
  store: Reader,
  filter: {
    readonly role?: string;
    readonly roles?: readonly string[];
    readonly states?: readonly QuestionState[];
  } = {},
): QuestionView[] {
  const states = filter.states ?? QUESTION_STATES;
  const roles = filter.role === undefined ? filter.roles : [filter.role];
  return store.index
    .rows("questions")
    .filter(
      (row) =>
        (roles === undefined || roles.includes(row.role as string)) &&
        states.includes(row.state as QuestionState),
    )
    .sort((a, b) => Number(a.opened_seq) - Number(b.opened_seq))
    .map((row) => questionView(store, withAnswer(store, row)));
}

/** Decision records in recording order, optionally of one work item. */
export function listDecisions(
  store: Reader,
  filter: { readonly work?: string } = {},
): DecisionRow[] {
  return store.index
    .rows("decisions")
    .filter((row) => filter.work === undefined || filter.work === row.work)
    .sort((a, b) => Number(a.seq) - Number(b.seq))
    .map(decisionRow);
}

/**
 * Validate a hold scope: `role` (the owner itself), `role:<ROLE>`, `app:<APP>`,
 * `work:<APP>:<WORK_ID>`, or the historical `work:<WORK_ID>` that `hold set` no longer writes.
 */
export function holdScope(scope: string): string {
  const [kind, ref, id, ...rest] = scope.split(":");
  ensure(
    rest.length === 0 &&
      ((kind === "role" && id === undefined && (ref === undefined || ROLE.test(ref))) ||
        (kind === "work" &&
          ref !== undefined &&
          (id === undefined ? WORK_ID.test(ref) : SLUG_PATTERN.test(ref) && WORK_ID.test(id))) ||
        (kind === "app" && ref !== undefined && id === undefined && SLUG_PATTERN.test(ref))),
    "invalid-scope",
  );
  return scope;
}

/** The role a role hold holds: its owner for `role`, the named role for `role:<ROLE>`. */
export function heldRole(row: ProjectionRow): string | null {
  const scope = row.scope as string;
  if (scope === "role") {
    return (row.role as string | null) ?? null;
  }
  return scope.startsWith("role:") ? scope.slice("role:".length) : null;
}

/** The app an app hold holds, or null for any other hold. */
export function heldApp(row: ProjectionRow): string | null {
  const scope = row.scope as string;
  return scope.startsWith("app:") ? scope.slice("app:".length) : null;
}

/**
 * True when a hold holds `role`: a role hold on it, or an app hold on its app, which covers every
 * role of the app, including roles added after the hold was set.
 */
export function holdsRole(row: ProjectionRow, role: string): boolean {
  return heldRole(row) === role || heldApp(row) === splitRoleKey(role).app;
}

function holdRow(store: Reader, id: string): Row | undefined {
  return store.index.get("holds", [id]);
}

function holdView(row: Row): HoldView {
  return {
    id: row.id as string,
    reason: row.reason as string,
    releasedAt: (row.released_at as string | null) ?? null,
    role: (row.role as string | null) ?? null,
    scope: row.scope as string,
    setAt: row.set_at as string,
    source: (row.source as string | null) ?? null,
    state: row.state as HoldState,
  };
}

export interface HoldResult {
  readonly hold: HoldView;
  readonly duplicate: boolean;
}

/**
 * Set a hold owned by the caller. Without `id` it gets the next owner-scoped ID, `h-<owner>-<n>`.
 * Setting the same ID again with identical owner, scope and reason while it is active is a no-op;
 * any other reuse, including after release, is `id-conflict`.
 */
export function setHold(
  store: Store,
  actor: Actor,
  input: { readonly id?: string; readonly scope: string; readonly reason: string },
): HoldResult {
  const role = ownerOf(actor);
  ensure(input.id === undefined || RECORD_ID.test(input.id), "invalid-id");
  const scope = holdScope(input.scope);
  const reason = storeText(input.reason, 1000, "invalid-reason");
  return store.transaction(() => {
    const id = input.id ?? nextRecordId(store, "holds", `h-${idPart(role)}-`);
    const existing = holdRow(store, id);
    if (existing !== undefined) {
      ensure(
        existing.state === "active" &&
          existing.role === role &&
          existing.scope === scope &&
          existing.reason === reason,
        "id-conflict",
      );
      return { duplicate: true, hold: holdView(existing) };
    }
    store.append({
      actor,
      key: `hold.set:${id}`,
      kind: "hold.set",
      payload: { id, reason, role, scope },
    });
    return { duplicate: false, hold: holdView(holdRow(store, id)!) };
  });
}

/** What a hold holds, for the wakes after a release: one role, every role of an app, or neither. */
export function holdTarget(
  store: Reader,
  id: string,
): { readonly role: string } | { readonly app: string } | null {
  ensure(HOLD_REF.test(id), "invalid-id");
  const row = holdRow(store, id);
  if (row === undefined) {
    return null;
  }
  const role = heldRole(row);
  const app = heldApp(row);
  return role !== null ? { role } : app !== null ? { app } : null;
}

/** Release the caller's own hold, or any hold for the operator. Repeating a release is a no-op. */
export function releaseHold(store: Store, actor: Actor, id: string): HoldResult {
  const role = ownerOf(actor);
  ensure(HOLD_REF.test(id), "invalid-id");
  return store.transaction(() => {
    const row = holdRow(store, id);
    ensure(row !== undefined, "missing");
    ensure(row.role === role || isOperator(actor), "not-owner");
    if (row.state === "released") {
      return { duplicate: true, hold: holdView(row) };
    }
    store.append({ actor, key: `hold.released:${id}`, kind: "hold.released", payload: { id } });
    return { duplicate: false, hold: holdView(holdRow(store, id)!) };
  });
}

/**
 * Holds in setting order, optionally owned by or holding one of `roles` (an app hold holds every
 * role of its app), in the given states.
 */
export function listHolds(
  store: Reader,
  filter: { readonly roles?: readonly string[]; readonly states?: readonly HoldState[] } = {},
): HoldView[] {
  const states = filter.states ?? HOLD_STATES;
  const roles = filter.roles;
  return store.index
    .rows("holds")
    .filter(
      (row) =>
        (roles === undefined ||
          roles.includes(row.role as string) ||
          roles.some((role) => holdsRole(row, role))) &&
        states.includes(row.state as HoldState),
    )
    .sort((a, b) => Number(a.set_seq) - Number(b.set_seq))
    .map(holdView);
}

type GuardResult = WakeGuard & {
  readonly blocker?: {
    readonly kind: "question" | "hold";
    readonly id: string;
    readonly owner: string | null;
    readonly native?: { readonly turnId: string; readonly itemId: string };
  };
};

/**
 * The store wake guard for send-time wakes: a recipient with a pending question, or an active hold
 * on its role or its app, gets no wake. A wake never answers or clears either.
 */
export function questionHoldGuard(
  store: Store,
  role: string,
  harness?: string | null,
): GuardResult {
  const pending = store.index
    .rows("questions")
    .filter((row) => row.role === role && row.state === "pending")
    .sort((a, b) => Number(a.opened_seq) - Number(b.opened_seq))[0];
  if (pending === undefined) {
    return holdGuard(store, role, harness);
  }
  const id = pending.id as string;
  const native = readCodexQuestion(store, id)?.native;
  return {
    blocker: {
      id,
      kind: "question",
      owner: role,
      ...(native == null ? {} : { native: { itemId: native.item, turnId: native.turn } }),
    },
    reason: "recipient-question-pending",
    status: "blocked",
  };
}

/** The wake guard without the pending-question check: role and app holds only. */
export function holdGuard(store: Store, role: string, harness?: string | null): GuardResult {
  // A handoff hold quiets the source. The target must be woken to release that hold.
  const targetHolds = new Set(
    store.index
      .rows("handoff_roles")
      .filter(
        (row) =>
          row.role === role &&
          store.index.get("handoffs", [row.handoff!])?.to_harness === (harness ?? ""),
      )
      .map((row) => handoffHoldId(row.handoff as string, role)),
  );
  const hold = store.index
    .rows("holds")
    .filter(
      (row) => holdsRole(row, role) && row.state === "active" && !targetHolds.has(row.id as string),
    )
    .sort((a, b) => Number(a.set_seq) - Number(b.set_seq))[0];
  return hold === undefined
    ? { status: "clear" }
    : {
        blocker: { id: hold.id as string, kind: "hold", owner: role },
        reason: "recipient-hold-active",
        status: "blocked",
      };
}

/**
 * The `work start` and `work show` hold port: active holds that cover the item. A `work:` hold
 * covers it by ID (and repository, for an imported hold), a role hold when it holds the item's
 * owner, and an app hold when it names the item's app or the repository it is stored under.
 */
export const storeHolds: HoldLookup = (store, ref, cover) => {
  return store.index
    .rows("holds")
    .filter((row) => row.state === "active")
    .filter((row) => {
      const scope = row.scope as string;
      if (scope === "role" || scope.startsWith("role:")) {
        return cover?.owner != null && heldRole(row) === cover.owner;
      }
      if (scope.startsWith("app:")) {
        const app = scope.slice("app:".length);
        return app === cover?.appId || app === ref.repository;
      }
      return (JSON.parse(row.work as string) as { id: string; repository: string | null }[]).some(
        (item) =>
          item.id === ref.id && (item.repository === null || item.repository === ref.repository),
      );
    })
    .map((row) => ({
      hold: {
        id: row.id as string,
        owner: (row.role as string | null) ?? null,
        reason: row.reason as string,
      },
      seq: Number(row.set_seq),
    }))
    .sort((a, b) => a.seq - b.seq)
    .map(({ hold }): CoveringHold => hold);
};

/** An open hold that covers a work item, as `work start` sees it. */
export interface CoveringHold {
  readonly id: string;
  readonly owner: string | null;
  readonly reason: string | null;
}

/** What else a hold may cover besides the item itself: its owner role and its app. */
export interface HoldCover {
  readonly owner: string | null;
  /** The item's app ID, or null outside an app. */
  readonly appId: string | null;
}

/** The hold seam of `work start` and `work show`; the default is `storeHolds`. */
export type HoldLookup = (
  store: Pick<Store, "index" | "events">,
  ref: WorkRef,
  cover?: HoldCover,
) => readonly CoveringHold[];
