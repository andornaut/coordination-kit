// The question verbs: `question open|answer|cancel|list`.
// Writes record the caller: the session, or the operator at a plain shell; `question open` needs a
// session. A refused `question answer` on a pending question adds `pending` to its refusal line:
// the question and the crew whose wakes it still withholds.

import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { splitCrewKey } from "../../core/address.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE, type Handler } from "../../core/cli/io.ts";
import { systemGit } from "../../core/git.ts";
import {
  normalizeOptions,
  QUESTION_STATES,
  type QuestionState,
  RECORD_ID,
} from "../../store/decisions/questions.ts";
import {
  type AnswerContext,
  storePendingQuestionOwner,
  storeQuestionAnswer,
  storeQuestionCancel,
  storeQuestionList,
  storeQuestionOpen,
} from "../../store/decisions/questionService.ts";
import { appCheckout, appNamed, listApps, workFilePath } from "../../work/apps.ts";
import { parseDecisions } from "../../workfiles/decisions.ts";
import { required, text, Usage, type Values } from "../args.ts";
import { storeContext, storeVerb, workItem } from "./context.ts";
import { messageId, questionId, wellFormedAddress } from "./messages.ts";
import { answerText, cancelText, listText, openText } from "./questionText.ts";

export const QUESTION_OPEN_OPTIONS = {
  "depends-on": { multiple: true, type: "string" },
  id: { type: "string" },
  message: { type: "string" },
  option: { multiple: true, type: "string" },
  "option-json": { multiple: true, type: "string" },
  title: { type: "string" },
  work: { type: "string" },
} as const;

export const QUESTION_ANSWER_OPTIONS = {
  by: { type: "string" },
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

function optional<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, string>);
}

/**
 * The answer verb's context: this host's name, and the decision lines of the work file in the main
 * checkout of the owner's app.
 */
function answerContext(context: ReturnType<typeof storeContext>): AnswerContext {
  return {
    ...context,
    hostname: hostname(),
    workDecisions: (owner, work) => {
      try {
        const apps = listApps(systemGit(context.env), context.layout);
        const app = appNamed(apps, splitCrewKey(owner).app);
        const file = readFileSync(join(appCheckout(app), workFilePath(app, work)), "utf8");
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
 * optionally linking a taken message with `--message UUID`, then `question answer ID --text
 * TEXT` for the exact user reply and permitted scope.
 * Only after handling within that scope, reconcile the message with `msg close UUID --question
 * ID`.
 */
export const questionOpen: Handler = storeVerb(
  "question open",
  QUESTION_OPEN_OPTIONS,
  (context, values) => {
    const labels = values.option;
    const descriptions = values["option-json"];
    const dependencies = values["depends-on"];
    if (labels !== undefined && descriptions !== undefined) {
      throw new Usage("give --option or --option-json, not both");
    }
    let entries: unknown = labels;
    if (Array.isArray(descriptions)) {
      try {
        entries = descriptions.map((entry) => JSON.parse(entry) as unknown);
      } catch {
        throw new Usage("--option-json takes a JSON value");
      }
    }
    const options = entries === undefined ? undefined : normalizeOptions(entries);
    const work = text(values, "work");
    const message = text(values, "message");
    const id = text(values, "id");
    return storeQuestionOpen(context, {
      ...(Array.isArray(dependencies)
        ? {
            dependsOn: dependencies.map((value) => {
              const { app, id } = workItem(context, "--depends-on", value);
              return { id, repository: app };
            }),
          }
        : {}),
      ...(message === undefined ? {} : { message: messageId("--message", message) }),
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
 * After any failure, name the question that is still pending and the crew whose send-time wakes
 * its guard withholds, so a failed answer is not mistaken for a closed question: a JSON refusal
 * line gains `pending: {question, wakeGuard}`, and any other failure after the arguments parsed a
 * hint line. A usage error keeps its one hint naming the command's help.
 */
function pendingQuestionHint(handler: Handler): Handler {
  return async (io, root, args) => {
    let err = "";
    const code = await handler({ ...io, err: (text) => (err += text) }, root, args);
    const id = code === EXIT_OK ? null : questionIdArgument(args);
    if (id !== null) {
      const owner = await Promise.resolve()
        .then(() => storePendingQuestionOwner(storeContext(io, root), id))
        .catch(() => null);
      if (owner !== null && code === EXIT_REFUSED && io.format === "json") {
        const refusal = JSON.parse(err) as Record<string, unknown>;
        err = `${JSON.stringify({ ...refusal, pending: { question: id, wakeGuard: owner } })}\n`;
      } else if (owner !== null && code !== EXIT_USAGE) {
        err +=
          `Hint: question ${id} stays pending, and its wake guard withholds send-time wakes ` +
          `to ${owner} until it is answered or cancelled.\n`;
      }
    }
    if (err !== "") {
      io.err(err);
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
        ...optional("by", text(values, "by")),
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
