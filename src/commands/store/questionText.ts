// The text forms of the question verbs.
import { counted, indented, nextLine, oneLine, textOf, titled } from "../../core/cli/text.ts";
import type { QuestionView } from "../../store/decisions/questions.ts";
import type {
  AnswerOutput,
  QuestionOutput,
  storeQuestionCancel,
  storeQuestionList,
} from "../../store/decisions/questionService.ts";
import type { Asked } from "../args.ts";
import type { SessionLookup } from "../sessionLookup.ts";

const named = ({ address, id }: QuestionView) => `question ${id} of ${address}`;

export function openText({ duplicate, question }: QuestionOutput): string {
  const { id } = question;
  return textOf([
    `${duplicate ? "Already recorded" : "Opened"} ${named(question)}`,
    ...nextLine(`question answer ${id} --text TEXT, with the user's exact reply`),
  ]);
}

type Closed = Awaited<ReturnType<typeof storeQuestionCancel>>;

/** The messages that still wait for the role once its question no longer holds back their wakes. */
function waitingLine({ question, wake }: Closed): string[] {
  const count = wake.messagesPending?.count ?? 0;
  return count === 0
    ? []
    : [`${counted(count, "message")} for ${question.address} that no session has read: msg list`];
}

export function answerText(result: AnswerOutput): string {
  const { decisionLine, duplicate, question } = result;
  const work = question.answer?.work ?? null;
  return textOf([
    `${duplicate ? "Already recorded" : "Recorded"} the answer to ${named(question)}`,
    `Decision line for ${work === null ? "a work file" : `the work file of ${work}`}:`,
    ...indented(decisionLine),
    ...waitingLine(result),
  ]);
}

export function cancelText(result: Closed): string {
  const { duplicate, question } = result;
  return textOf([
    `${duplicate ? "Already cancelled" : "Cancelled"} ${named(question)}`,
    ...waitingLine(result),
  ]);
}

/** One listed question: its line, then its options, answer and reason. */
export function questionLines(question: QuestionView): string[] {
  const { address, answer, id, options, reason, state, title, work } = question;
  return [
    `- ${id} of ${address}, ${state}${work === null ? "" : `, for ${work}`}: ${oneLine(title)}`,
    ...(options ?? []).map(({ label }, index) => `    Option ${index + 1}: ${oneLine(label)}`),
    ...(answer === undefined ? [] : [`    Answer by ${answer.by}: ${oneLine(answer.text)}`]),
    ...(reason === null ? [] : [`    Reason: ${oneLine(reason)}`]),
  ];
}

export function listText(
  { questions }: Awaited<ReturnType<typeof storeQuestionList>>,
  _find: SessionLookup,
  { about, values: { state } }: Asked,
): string {
  const noun =
    state === undefined ? "question" : `${String(state).split(",").join(" or ")} question`;
  return textOf([
    titled(counted(questions.length, noun), about),
    ...questions.flatMap(questionLines),
  ]);
}
