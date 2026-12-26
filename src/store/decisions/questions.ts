// Questions over the store. A question is a pending prompt owned by one role; answering it closes
// it and records the exact answer. Every writer trusts its `actor`: the CLI resolves it from the
// session first, and these functions refuse any other owner's record unless the caller is the
// operator.
import { privateText } from "../../core/privateText.ts";
import type { Harness } from "../../registry/schema.ts";
import type { Store } from "../db.ts";
import type { Cell, ProjectionRow } from "../projectionIndex.ts";
import { secretShape } from "../secrets.ts";
import { isOperator, type SessionActor } from "../sessions/identity.ts";
import {
  type Actor,
  ADDRESS,
  type CodexQuestionInput,
  ensure,
  type Json,
  ReasonedStoreError,
  type WakeGuard,
} from "../types.ts";

/**
 * Question IDs: role-scoped `q-<role>-<n>` when generated, else lower-case letters, digits
 * and `-`, so a decision line's `answers` names any question.
 */
export const RECORD_ID = /^[a-z0-9][a-z0-9-]{0,127}$/;
const MAX_OPTIONS = 8;

export type QuestionState = "pending" | "answered" | "cancelled";
export const QUESTION_STATES: readonly QuestionState[] = ["pending", "answered", "cancelled"];

export interface QuestionOption {
  readonly label: string;
}

export interface QuestionView {
  readonly id: string;
  readonly address: string;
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
  readonly codex?: CodexQuestionInput;
}

interface RecordedAnswer {
  readonly at: string;
  readonly by: string;
  readonly text: string;
  /** The work item its decision line belongs to, or null. */
  readonly work: string | null;
}

type Row = ProjectionRow;
type Reader = Pick<Store, "index">;

function ownerOf(actor: Actor): string {
  ensure(actor.address !== null && ADDRESS.test(actor.address), "actor-invalid");
  return actor.address;
}

/**
 * The next free role-scoped ID, `q-<role>-<n>`, with `/` and `_` in the address written as `-`,
 * skipping `reservedId`.
 */
function nextQuestionId(store: Reader, address: string, reservedId?: string): string {
  const prefix = `q-${address.replaceAll(/[/_]/g, "-")}-`;
  let max = 0;
  for (const row of store.index.rows("questions")) {
    const id = row.id as string;
    const rest = id.startsWith(prefix) ? id.slice(prefix.length) : "";
    if (/^[1-9][0-9]*$/.test(rest)) {
      max = Math.max(max, Number(rest));
    }
  }
  const id = `${prefix}${max + 1}`;
  return id === reservedId ? `${prefix}${max + 2}` : id;
}

/** One line of private store text: a reason or option. */
function storeText(value: string, max: number, code: string): string {
  ensure(
    typeof value === "string" &&
      value.trim() !== "" &&
      value.length <= max &&
      !/[\r\n]/.test(value),
    code,
  );
  ensure(secretShape(value) === null, "body-secret");
  return value;
}

/**
 * Decision text goes into a public work file: one line with no secret shape, home-directory path,
 * UUID or `hostname`, this machine's host name as the caller read it; the host name is never
 * stored.
 */
export function publicText(hostname: string, value: string): string {
  storeText(value, 1000, "text-invalid");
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

function questionView(row: Row): QuestionView {
  const nullable = (key: string) => (row[key] as string | null) ?? null;
  const answer = recordedAnswer(row);
  const thread = nullable("codex_thread");
  return {
    ...(answer === undefined ? {} : { answer }),
    closedAt: nullable("closed_at"),
    ...(thread === null ? {} : { codex: { thread } }),
    address: row.address as string,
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

/** Options as a prompt shows them: 1 to 8 labels. */
function questionOptions(labels: readonly string[]): QuestionOption[] {
  ensure(labels.length >= 1 && labels.length <= MAX_OPTIONS, "options-invalid");
  return labels.map((label) => ({ label: storeText(label, 200, "options-invalid") }));
}

/** A comparable form of an option list. */
function optionsKey(options: readonly QuestionOption[] | null): string {
  return JSON.stringify(options?.map(({ label }) => label) ?? null);
}

interface OpenInput {
  /** The opener's harness, recorded on the event; a Codex one also records its thread. */
  readonly harness?: Harness;
  readonly id?: string;
  readonly title: string;
  readonly work?: string;
  readonly options?: readonly string[];
}

interface QuestionResult {
  readonly question: QuestionView;
  /** The same open, answer or cancel was already recorded; nothing was written. */
  readonly duplicate: boolean;
}

/**
 * Record a pending prompt owned by the caller's role. Without `id` it gets the next role-scoped
 * ID. Reopening an ID with identical owner, title, work and options is a no-op; any other reuse is
 * `id-conflict`. The native prompt itself is never touched.
 */
export function openQuestion(
  store: Store,
  actor: Actor,
  input: OpenInput,
  reservedId?: string,
): QuestionResult {
  const address = ownerOf(actor);
  ensure(input.id === undefined || input.id !== reservedId, "question-id-reserved");
  const { title } = input;
  ensure(
    title.trim() !== "" &&
      title.isWellFormed() &&
      Buffer.byteLength(title, "utf8") <= 4096 &&
      !/[\r\0]/.test(title),
    "title-invalid",
  );
  ensure(secretShape(title) === null, "body-secret");
  const options = input.options === undefined ? null : questionOptions(input.options);
  return store.transaction(() => {
    const id = input.id ?? nextQuestionId(store, address, reservedId);
    const existing = questionRow(store, id);
    if (existing !== undefined) {
      ensure(
        existing.address === address &&
          existing.title === title &&
          ((existing.work as string | null) ?? null) === (input.work ?? null) &&
          optionsKey(parseOptions(existing.options)) === optionsKey(options),
        "id-conflict",
      );
      return { duplicate: true, question: questionView(existing) };
    }
    store.append({
      actor,
      key: `question.opened:${id}`,
      kind: "question.opened",
      payload: {
        ...(input.harness === "codex" ? { codex: { thread: actor.conversation } } : {}),
        ...(input.harness === undefined ? {} : { harness: input.harness }),
        address,
        id,
        options: options as unknown as Json,
        ...("session" in actor ? { session: (actor as SessionActor).session } : {}),
        title,
        work: input.work ?? null,
      },
    });
    return { duplicate: false, question: questionView(questionRow(store, id)!) };
  });
}

/** The role that owns a question, or null when there is none. */
export function questionOwner(store: Reader, id: string): string | null {
  const row = questionRow(store, id);
  return typeof row?.address === "string" ? row.address : null;
}

/**
 * The caller's own question, or any question for the operator; else `question-unknown` or
 * `owner-mismatch`.
 */
function ownQuestion(store: Store, actor: Actor, id: string): Row {
  const address = ownerOf(actor);
  const row = questionRow(store, id);
  if (row === undefined) {
    throw new ReasonedStoreError("question-unknown", id);
  }
  ensure(row.address === address || isOperator(actor), "owner-mismatch");
  return row;
}

/** An answer to an owned question; its work item defaults to the question's. */
interface AnswerRequest {
  readonly work?: string;
  readonly text: string;
}

/**
 * Record the user's exact answer, which closes the question. The owning role answers from any of
 * its sessions; native evidence never gates it. Repeating the recorded answer is a no-op
 * (`duplicate: true`); any other answer to a closed question is `question-closed`.
 */
export function recordQuestionAnswer(
  hostname: string,
  store: Store,
  actor: Actor,
  id: string,
  input: AnswerRequest,
): QuestionResult {
  const text = publicText(hostname, input.text);
  return store.transaction(() => {
    const row = ownQuestion(store, actor, id);
    const work = input.work ?? (row.work as string | null) ?? null;
    ensure(row.work == null || row.work === work, "work-mismatch");
    if (row.state !== "pending") {
      const recorded = recordedAnswer(row);
      ensure(
        recorded?.text === text && (input.work === undefined || recorded.work === work),
        "question-closed",
      );
      return { duplicate: true, question: questionView(row) };
    }
    store.append({
      actor,
      key: `question.answer-recorded:${id}`,
      kind: "question.answer-recorded",
      payload: { by: "user", id, text, work },
    });
    return { duplicate: false, question: questionView(questionRow(store, id)!) };
  });
}

/**
 * Cancel the caller's own pending question with a reason. The owning role cancels from any of
 * its sessions.
 */
export function cancelQuestion(
  store: Store,
  actor: Actor,
  id: string,
  reason: string,
): QuestionResult {
  const why = storeText(reason, 1000, "reason-invalid");
  return store.transaction(() => {
    const row = ownQuestion(store, actor, id);
    if (row.state !== "pending") {
      ensure(row.state === "cancelled" && row.reason === why, "question-closed");
      return { duplicate: true, question: questionView(row) };
    }
    store.append({
      actor,
      key: `question.cancelled:${id}`,
      kind: "question.cancelled",
      payload: { id, reason: why },
    });
    return { duplicate: false, question: questionView(questionRow(store, id)!) };
  });
}

/** Questions in opening order, optionally of one owner or of `roles`, in the given states. */
export function listQuestions(
  store: Reader,
  filter: {
    readonly roles?: readonly string[];
    readonly states?: readonly QuestionState[];
  } = {},
): QuestionView[] {
  const states = filter.states ?? QUESTION_STATES;
  const { roles } = filter;
  return store.index
    .rows("questions")
    .filter(
      (row) =>
        (roles === undefined || roles.includes(row.address as string)) &&
        states.includes(row.state as QuestionState),
    )
    .sort((a, b) => Number(a.opened_seq) - Number(b.opened_seq))
    .map((row) => questionView(row));
}

/**
 * The store wake guard for send-time wakes: a pending question withholds the wakes to the session
 * that asked it. A wake never answers or clears it.
 */
export function questionGuard(store: Store, address: string, session: string | null): WakeGuard {
  const pending = store.index
    .rows("questions")
    .filter((row) => row.address === address && row.session === session && row.state === "pending")
    .sort((a, b) => Number(a.opened_seq) - Number(b.opened_seq))[0];
  return pending === undefined
    ? { status: "clear" }
    : {
        blocker: { id: pending.id as string, kind: "question", owner: address },
        reason: "recipient-question-pending",
        status: "blocked",
      };
}
