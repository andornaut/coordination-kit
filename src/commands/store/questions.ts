// The question verbs: `question open|answer|cancel|list`.
// Writes record the caller: the session, or the operator at a plain shell; `question open` needs a
// session. A refused `question answer` says when its question is still pending.

import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { splitAddress } from "../../core/address.ts";
import { EXIT_OK, EXIT_USAGE, type Handler } from "../../core/cli/io.ts";
import { systemGit } from "../../core/git.ts";
import { QUESTION_STATES, type QuestionState, RECORD_ID } from "../../store/decisions/questions.ts";
import {
  type AnswerContext,
  storeQuestionAnswer,
  storeQuestionCancel,
  storeQuestionList,
  storeQuestionOpen,
  storeQuestionPending,
} from "../../store/decisions/questionService.ts";
import { listProjects, projectCheckout, projectNamed, workFilePath } from "../../work/projects.ts";
import { parseDecisions } from "../../workfiles/decisions.ts";
import { required, text, Usage, type Values } from "../args.ts";
import { storeContext, storeVerb, workItem } from "./context.ts";
import { questionId, wellFormedAddress } from "./messages.ts";
import { answerText, cancelText, listText, openText } from "./questionText.ts";

export const QUESTION_OPEN_OPTIONS = {
  id: { type: "string" },
  option: { multiple: true, type: "string" },
  title: { type: "string" },
  work: { type: "string" },
} as const;

export const QUESTION_ANSWER_OPTIONS = {
  id: { type: "string" },
  text: { type: "string" },
  work: { type: "string" },
} as const;

export const QUESTION_CANCEL_OPTIONS = {
  id: { type: "string" },
  reason: { type: "string" },
} as const;

export const QUESTION_LIST_OPTIONS = { state: { type: "string" } } as const;

function state<T extends string>(values: Values, states: readonly T[]): T[] | undefined {
  const value = text(values, "state");
  if (value === undefined) {
    return undefined;
  }
  if (!(states as readonly string[]).includes(value)) {
    throw new Usage(`--state must be one of ${states.join(", ")}`);
  }
  return [value as T];
}

/**
 * The answer verb's context: this host's name, and the decision lines of the work file in the main
 * checkout of the owner's project.
 */
function answerContext(context: ReturnType<typeof storeContext>): AnswerContext {
  return {
    ...context,
    hostname: hostname(),
    workDecisions: (owner, work) => {
      try {
        const projects = listProjects(systemGit(context.env), context.layout);
        const project = projectNamed(projects, splitAddress(owner).project);
        const file = readFileSync(
          join(projectCheckout(project), workFilePath(project, work)),
          "utf8",
        );
        const lines = file.split("\n");
        return parseDecisions(file).decisions.map(({ answers, id, line }) => ({
          answers,
          line: lines[line - 1]!.trimEnd(),
          n: Number(id.slice(1)),
        }));
      } catch {
        return null;
      }
    },
  };
}

/**
 * Record the visible prompt and choices with `question open --title TEXT --option LABEL ...`,
 * then `question answer ID --text TEXT` for the exact user reply and permitted scope.
 */
export const questionOpen: Handler = storeVerb(
  "question open",
  QUESTION_OPEN_OPTIONS,
  (context, values) => {
    const options = values.option as string[] | undefined;
    const work = text(values, "work");
    const id = text(values, "id");
    return storeQuestionOpen(context, {
      title: required(values, "title"),
      ...(id === undefined ? {} : { id: questionId("ID", id) }),
      ...(work === undefined ? {} : { work: workItem(context, "--work", work) }),
      ...(options === undefined ? {} : { options }),
    });
  },
  openText,
);

/** The positional ID, read leniently so even a malformed command can name it. */
function questionIdArgument(args: readonly string[]): string | null {
  try {
    const { positionals } = parseArgs({
      allowPositionals: true,
      args: [...args],
      options: QUESTION_ANSWER_OPTIONS,
      strict: false,
    });
    const id = positionals[0];
    return typeof id === "string" && RECORD_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * After any failure in the text form, say that the question is still pending, so a failed answer is
 * not mistaken for a closed question. A usage error keeps its one hint naming the command's help.
 */
function pendingQuestionHint(handler: Handler): Handler {
  return async (io, root, args) => {
    const code = await handler(io, root, args);
    const id =
      io.format === "json" || code === EXIT_OK || code === EXIT_USAGE
        ? null
        : questionIdArgument(args);
    if (id !== null) {
      const pending = await Promise.resolve()
        .then(() => storeQuestionPending(storeContext(io, root), id))
        .catch(() => false);
      if (pending) {
        io.err(`Hint: question ${id} is still pending\n`);
      }
    }
    return code;
  };
}

export const questionAnswer: Handler = pendingQuestionHint(
  storeVerb(
    "question answer",
    QUESTION_ANSWER_OPTIONS,
    (context, values) => {
      const work = text(values, "work");
      return storeQuestionAnswer(answerContext(context), questionId("ID", required(values, "id")), {
        text: required(values, "text"),
        ...(work === undefined ? {} : { work: workItem(context, "--work", work) }),
      });
    },
    answerText,
  ),
);

export const questionCancel: Handler = storeVerb(
  "question cancel",
  QUESTION_CANCEL_OPTIONS,
  (context, values) =>
    storeQuestionCancel(
      context,
      questionId("ID", required(values, "id")),
      required(values, "reason"),
    ),
  cancelText,
);

export const questionList: Handler = storeVerb(
  "question list",
  QUESTION_LIST_OPTIONS,
  (context, values, addresses) => {
    const states = state<QuestionState>(values, QUESTION_STATES);
    return storeQuestionList(context, {
      addresses: addresses.map(wellFormedAddress),
      ...(states === undefined ? {} : { states }),
    });
  },
  listText,
  ["[ADDRESS...]"],
);
