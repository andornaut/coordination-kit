// Questions over the store. A question is a pending prompt owned by one crew; answering it closes
// it and records the exact answer. Every writer trusts its `actor`: the CLI resolves it from the
// session first, and these functions refuse any other owner's record unless the caller is the
// operator.
import { isCanonicalUuid, WORK_ID } from "../../core/ids.ts";
import { privateText } from "../../core/privateText.ts";
import { type Harness, HARNESSES } from "../../registry/schema.ts";
import type { Store } from "../db.ts";
import { sha256 } from "../eventCodec.ts";
import { isOpenMessageState } from "../messages/states.ts";
import type { Cell, ProjectionRow } from "../projectionIndex.ts";
import { secretShape } from "../secrets.ts";
import { isOperator, type SessionActor } from "../sessions/identity.ts";
import {
  type Actor,
  type CodexQuestionInput,
  CREW,
  ensure,
  type Json,
  type WakeGuard,
  type WorkRef,
} from "../types.ts";
import {
  type CodexQuestion,
  normalizeCodexQuestion,
  normalizeQuestionDependencies,
  readCodexQuestion,
  readQuestionDependencies,
} from "./codexQuestions.ts";

/**
 * Question IDs: crew-scoped `q-<crew>-<n>` when generated, else lower-case letters, digits
 * and `-`, so a decision line's `answers` names any question.
 */
export const RECORD_ID = /^[a-z0-9][a-z0-9-]{0,127}$/;
const BY = CREW;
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
  readonly crew: string;
  /** The session that asked, or the lead it passed to when that session left; else null. */
  readonly session: string | null;
  readonly title: string;
  readonly work: string | null;
  readonly options: readonly QuestionOption[] | null;
  readonly state: QuestionState;
  readonly openedAt: string;
  readonly closedAt: string | null;
  /** The cancellation reason. */
  readonly reason: string | null;
  readonly answer?: RecordedAnswer;
  readonly codex?: CodexQuestion;
  readonly dependsOn?: readonly WorkRef[];
}

export interface RecordedAnswer {
  readonly at: string;
  readonly by: string;
  readonly text: string;
  /** The work item its decision line belongs to, or null. */
  readonly work: string | null;
}

type Row = ProjectionRow;
type Reader = Pick<Store, "index">;

function ownerOf(actor: Actor): string {
  ensure(actor.crew !== null && CREW.test(actor.crew), "invalid-actor");
  return actor.crew;
}

/** A crew key as it appears in a generated `q-` or `h-` record ID. */
function idPart(crew: string): string {
  return crew.replaceAll(/[/_]/g, "-");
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
  ensure(privateText(hostname, value).length === 0, "text-not-public");
  return value;
}

function questionRow(store: Reader, id: string): Row | undefined {
  return store.index.get("questions", [id]);
}

function recordedAnswer(row: Row): RecordedAnswer | undefined {
  if (row.answer_at == null) {
    return undefined;
  }
  return {
    at: row.answer_at as string,
    by: row.answer_by as string,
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
  message: NonNullable<QuestionView["message"]>,
): void {
  const question = store.index.get("questions", [questionId]);
  const link = question && messageLink(question);
  ensure(
    question?.crew === recipient &&
      link?.id === message.id &&
      link.bodySha256 === message.bodySha256,
    "message-question-mismatch",
  );
  const opening = store.event(`question.opened:${questionId}`);
  const answer = store.event(`question.answer-recorded:${questionId}`);
  ensure(
    question.state === "answered" &&
      opening?.kind === "question.opened" &&
      opening.actor.crew === recipient &&
      opening.seq === question.opened_seq &&
      answer?.kind === "question.answer-recorded" &&
      answer.seq > opening.seq &&
      (answer.actor.crew === recipient || isOperator(answer.actor)) &&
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
  const dependencies = readQuestionDependencies(store, row.id as string);
  return {
    ...(message === undefined ? {} : { message }),
    ...(dependencies === undefined ? {} : { dependsOn: dependencies }),
    ...(answer === undefined ? {} : { answer }),
    closedAt: nullable("closed_at"),
    ...(codex === undefined ? {} : { codex }),
    crew: row.crew as string,
    id: row.id as string,
    openedAt: row.opened_at as string,
    options: parseOptions(row.options),
    reason: nullable("reason"),
    session: nullable("session"),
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

/** The next crew-scoped ID, `q-<crew>-<n>`, with `/` and `_` in the crew key written as `-`. */
function nextQuestionId(store: Store, crew: string, reservedId?: string): string {
  return nextRecordId(store, "questions", `q-${idPart(crew)}-`, reservedId);
}

export interface OpenInput {
  readonly message?: string;
  readonly codex?: CodexQuestionInput;
  readonly dependsOn?: readonly WorkRef[];
  /** The opener's harness, recorded on the event. */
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
 * Record a pending prompt owned by the caller's crew. Without `id` it gets the next crew-scoped
 * ID. Reopening an ID with identical owner, message, title, work and options is a no-op; any other reuse is
 * `id-conflict`. The native prompt itself is never touched.
 */
export function openQuestion(
  store: Store,
  actor: Actor,
  input: OpenInput,
  reservedId?: string,
): QuestionResult {
  const crew = ownerOf(actor);
  ensure(input.id === undefined || RECORD_ID.test(input.id), "invalid-id");
  ensure(input.id === undefined || input.id !== reservedId, "question-id-reserved");
  ensure(input.work === undefined || WORK_ID.test(input.work), "invalid-work");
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
    const id = input.id ?? nextQuestionId(store, crew, reservedId);
    const existing = questionRow(store, id);
    if (existing !== undefined) {
      const prior = readQuestionDependencies(store, id);
      ensure(
        existing.crew === crew &&
          messageLink(existing)?.id === input.message &&
          JSON.stringify(prior ?? []) === JSON.stringify(dependsOn ?? []) &&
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
          : { message: takenMessage(store, crew, input.message) }),
        ...(input.harness === undefined ? {} : { harness: input.harness }),
        crew,
        id,
        options: options as unknown as Json,
        ...("session" in actor ? { session: (actor as SessionActor).session } : {}),
        title,
        work: input.work ?? null,
      },
    });
    return { duplicate: false, question: questionView(store, questionRow(store, id)!) };
  });
}

/** The ID and body digest of an open message the crew has taken, for a question that cites it. */
function takenMessage(store: Store, crew: string, id: string) {
  ensure(isCanonicalUuid(id), "invalid-id");
  const row = store.index.get("messages", [id]);
  ensure(row !== undefined, "missing");
  ensure(row.to_crew === crew, "not-recipient");
  ensure(isOpenMessageState(row.state), "already-closed");
  ensure(row.taken_seq != null, "message-not-taken");
  ensure(
    typeof row.body === "string" && row.body_sha256 === sha256(row.body),
    "message-body-mismatch",
  );
  return { bodySha256: row.body_sha256, id };
}

/** The crew that owns a question, or null when there is none. */
export function questionOwner(store: Reader, id: string): string | null {
  const row = store.index.get("questions", [id]);
  return typeof row?.crew === "string" ? row.crew : null;
}

/** The caller's own question, or any question for the operator; else `missing` or `not-owner`. */
function ownQuestion(store: Store, actor: Actor, id: string): Row {
  const crew = ownerOf(actor);
  ensure(RECORD_ID.test(id), "invalid-id");
  const row = questionRow(store, id);
  ensure(row !== undefined, "missing");
  ensure(row.crew === crew || isOperator(actor), "not-owner");
  return row;
}

/** An answer to an owned question; its work item defaults to the question's. */
interface AnswerRequest {
  readonly work?: string;
  readonly text: string;
  /** `user` unless another decider is named. */
  readonly by?: string;
}

/** Explicit answers to native prompts come from the user; other questions accept any `by`. */
function validatePromptRespondent(store: Store, row: Row, by: string): void {
  if (row.state !== "pending" || by === "user") {
    return;
  }
  const opening = store.eventAt(Number(row.opened_seq));
  const harness = opening?.payload.harness;
  ensure(
    !(HARNESSES as readonly unknown[]).includes(harness) &&
      readCodexQuestion(store, row.id as string) === undefined,
    "invalid-by",
  );
}

/**
 * Record the exact answer, which closes the question. The owning crew answers from any of its
 * sessions; native evidence never gates it. Repeating the recorded answer is a no-op
 * (`duplicate: true`); any other answer to a closed question is `already-closed`.
 */
export function recordQuestionAnswer(
  hostname: string,
  store: Store,
  actor: Actor,
  id: string,
  input: AnswerRequest,
): QuestionResult {
  ensure(input.work === undefined || WORK_ID.test(input.work), "invalid-work");
  const text = publicText(hostname, input.text);
  const by = input.by ?? "user";
  ensure(BY.test(by), "invalid-by");
  return store.transaction(() => {
    const row = ownQuestion(store, actor, id);
    const work = input.work ?? (row.work as string | null) ?? null;
    ensure(row.work == null || row.work === work, "work-mismatch");
    if (row.state !== "pending") {
      const recorded = recordedAnswer(row);
      ensure(
        recorded?.text === text &&
          recorded.by === by &&
          (input.work === undefined || recorded.work === work),
        "already-closed",
      );
      return { duplicate: true, question: questionView(store, row) };
    }
    validatePromptRespondent(store, row, by);
    store.append({
      actor,
      key: `question.answer-recorded:${id}`,
      kind: "question.answer-recorded",
      payload: { by, id, text, work },
    });
    return { duplicate: false, question: questionView(store, questionRow(store, id)!) };
  });
}

/**
 * Cancel the caller's own pending question with a reason. The owning crew cancels from any of
 * its sessions.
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

/** Questions in opening order, optionally of one owner or of `crews`, in the given states. */
export function listQuestions(
  store: Reader,
  filter: {
    readonly crews?: readonly string[];
    readonly states?: readonly QuestionState[];
  } = {},
): QuestionView[] {
  const states = filter.states ?? QUESTION_STATES;
  const { crews } = filter;
  return store.index
    .rows("questions")
    .filter(
      (row) =>
        (crews === undefined || crews.includes(row.crew as string)) &&
        states.includes(row.state as QuestionState),
    )
    .sort((a, b) => Number(a.opened_seq) - Number(b.opened_seq))
    .map((row) => questionView(store, row));
}

type GuardResult = WakeGuard & {
  readonly blocker?: {
    readonly kind: "question";
    readonly id: string;
    readonly owner: string | null;
  };
};

/**
 * The store wake guard for send-time wakes: a pending question withholds the wakes to the session
 * that asked it. A wake never answers or clears it.
 */
export function questionGuard(store: Store, crew: string, session: string | null): GuardResult {
  const pending = store.index
    .rows("questions")
    .filter((row) => row.crew === crew && row.session === session && row.state === "pending")
    .sort((a, b) => Number(a.opened_seq) - Number(b.opened_seq))[0];
  return pending === undefined
    ? { status: "clear" }
    : {
        blocker: { id: pending.id as string, kind: "question", owner: crew },
        reason: "recipient-question-pending",
        status: "blocked",
      };
}
