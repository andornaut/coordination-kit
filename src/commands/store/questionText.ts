// The text forms of the question verbs.
import { counted, indented, nextLine, oneLine, textOf } from "../../core/cli/text.ts";
import type { QuestionView } from "../../store/decisions/questions.ts";
import type {
  AnswerOutput,
  QuestionOutput,
  storeQuestionCancel,
  storeQuestionList,
} from "../../store/decisions/questionService.ts";

export function openText({ duplicate, question: { id } }: QuestionOutput): string {
  return textOf([
    duplicate ? `Question ${id} is already recorded` : `Opened question ${id}`,
    ...nextLine(`question answer ${id} --text TEXT, with the user's exact reply`),
  ]);
}

type Closed = Awaited<ReturnType<typeof storeQuestionCancel>>;

/** The messages that still wait for the crew once its question no longer holds back their wakes. */
function waitingLine({ question, wake }: Closed): string[] {
  const count = wake.inboxPending?.count ?? 0;
  return count === 0
    ? []
    : [`${counted(count, "message")} for ${question.crew} in its inbox: msg inbox`];
}

export function answerText(result: AnswerOutput): string {
  const { decisionLine, duplicate, question } = result;
  const work = question.answer?.work ?? null;
  return textOf([
    `${duplicate ? "Already recorded" : "Recorded"} the answer to question ${question.id}`,
    `Decision line for ${work === null ? "a work file" : `the work file of ${work}`}:`,
    ...indented(decisionLine),
    ...waitingLine(result),
  ]);
}

export function cancelText(result: Closed): string {
  const { duplicate, question } = result;
  return textOf([
    `${duplicate ? "Already cancelled" : "Cancelled"} question ${question.id}`,
    ...waitingLine(result),
  ]);
}

/** One listed question: its line, then its options, dependencies, answer and reason. */
export function questionLines(question: QuestionView): string[] {
  const { answer, crew, dependsOn = [], id, options, reason, state, title, work } = question;
  return [
    `- ${id} of ${crew}, ${state}${work === null ? "" : `, for ${work}`}: ${oneLine(title)}`,
    ...(options ?? []).map(
      ({ description, label }, index) =>
        `    Option ${index + 1}: ${oneLine(label)}${description === undefined ? "" : ` (${oneLine(description)})`}`,
    ),
    ...(dependsOn.length === 0
      ? []
      : [`    Holds back: ${dependsOn.map((ref) => `${ref.repository}:${ref.id}`).join(", ")}`]),
    ...(answer === undefined ? [] : [`    Answer by ${answer.by}: ${oneLine(answer.text)}`]),
    ...(reason === null ? [] : [`    Reason: ${oneLine(reason)}`]),
  ];
}

export function listText({ questions }: Awaited<ReturnType<typeof storeQuestionList>>): string {
  return textOf([counted(questions.length, "question"), ...questions.flatMap(questionLines)]);
}
