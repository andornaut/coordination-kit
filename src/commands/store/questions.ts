// The question and hold verbs: `question open|answer|cancel|list` and `hold set|release|list`.
// Writes record the caller: the session's binding, or the operator at a plain shell; `question
// open` needs a session. Each prints one JSON object on stdout. A refused `question answer` on a
// pending question adds `pending` to its refusal line: the question and the role whose wakes it
// still withholds.

import { hostname } from "node:os";
import { parseArgs } from "node:util";

import { splitRoleKey } from "../../core/address.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE, type Handler } from "../../core/cli/io.ts";
import { systemGit } from "../../core/git.ts";
import {
  HOLD_STATES,
  type HoldState,
  normalizeOptions,
  QUESTION_STATES,
  type QuestionState,
  RECORD_ID,
} from "../../store/decisions/questions.ts";
import {
  type AnswerContext,
  storeHoldList,
  storeHoldRelease,
  storeHoldSet,
  storePendingQuestionOwner,
  storeQuestionAnswer,
  storeQuestionCancel,
  storeQuestionList,
  storeQuestionOpen,
} from "../../store/decisions/questionService.ts";
import { StoreError } from "../../store/types.ts";
import { appNamed, listApps, mainWorkFile } from "../../work/apps.ts";
import { required, text, Usage, type Values } from "../args.ts";
import { storeContext, storeVerb, workItem, workReference } from "./context.ts";
import { wellFormedAddress } from "./messages.ts";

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
  "store-only": { type: "boolean" },
  supersedes: { type: "string" },
  text: { type: "string" },
  work: { type: "string" },
} as const;

export const QUESTION_CANCEL_OPTIONS = {
  id: { type: "string" },
  reason: { type: "string" },
} as const;

/** `id` is the optional ADDRESS positional. */
export const QUESTION_LIST_OPTIONS = {
  id: { type: "string" },
  state: { type: "string" },
} as const;

/** `id` is the optional hold ID before the TARGET positional. */
export const HOLD_SET_OPTIONS = {
  id: { type: "string" },
  reason: { type: "string" },
} as const;

export const HOLD_RELEASE_OPTIONS = { id: { type: "string" } } as const;

export const HOLD_LIST_OPTIONS = QUESTION_LIST_OPTIONS;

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

/** The optional ADDRESS positional of a list verb, well formed. */
function addresses(values: Values): string[] {
  const value = text(values, "id");
  return value === undefined ? [] : [wellFormedAddress(value)];
}

/** The answer verbs' context: this host's name and the owner app's main work file. */
function answerContext(context: ReturnType<typeof storeContext>): AnswerContext {
  return {
    ...context,
    hostname: hostname(),
    workFile: (owner, work) => {
      const git = systemGit(context.env);
      const app = appNamed(listApps(git, context.layout), splitRoleKey(owner).app);
      return mainWorkFile(git, app, work);
    },
  };
}

/**
 * Record the visible prompt and choices with `question open --title TEXT --option LABEL ...`,
 * optionally linking a collected original with `--message UUID`, then `question answer ID --text
 * TEXT` for the exact user reply and permitted scope; repeating it retries the decision line.
 * Only after handling within that scope, reconcile the original with `msg close UUID --question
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
    return storeQuestionOpen(context, {
      ...(Array.isArray(dependencies)
        ? {
            dependsOn: dependencies.map((value) => {
              const { app, id } = workItem(context, value);
              return { id, repository: app };
            }),
          }
        : {}),
      ...optional("message", text(values, "message")),
      title: required(values, "title"),
      ...optional("id", text(values, "id")),
      ...(work === undefined ? {} : { work: workItem(context, work) }),
      ...(options === undefined ? {} : { options }),
    });
  },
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
 * After any failure, name the question that is still pending and the role whose send-time wakes
 * its guard withholds, so a failed answer is not mistaken for a closed question: a refusal line
 * gains `pending: {question, wakeGuard}`, and a failure after the arguments parsed a hint line. A
 * usage error keeps its one hint naming the command's help.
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
      if (owner !== null && code === EXIT_REFUSED) {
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
  storeVerb("question answer", QUESTION_ANSWER_OPTIONS, async (context, values) => {
    const work = text(values, "work");
    const answer = text(values, "text");
    if (answer === undefined) {
      for (const name of ["by", "supersedes"]) {
        if (values[name] !== undefined) {
          throw new Usage(`--${name} needs --text`, { kind: "missing", name: "text" });
        }
      }
    }
    try {
      return await storeQuestionAnswer(answerContext(context), required(values, "id"), {
        ...(answer === undefined
          ? {}
          : {
              answer: {
                text: answer,
                ...optional("by", text(values, "by")),
                ...optional("supersedes", text(values, "supersedes")),
              },
            }),
        ...(values["store-only"] === true ? { storeOnly: true } : {}),
        ...(work === undefined ? {} : { work: workItem(context, work) }),
      });
    } catch (error) {
      // Only `--supersedes` needs a work ID before one is recorded.
      if (
        error instanceof StoreError &&
        error.code === "question-work-required" &&
        values.supersedes !== undefined
      ) {
        throw new Usage("--supersedes needs --work when the question has no work item", {
          kind: "missing",
          name: "work",
        });
      }
      throw error;
    }
  }),
);

export const questionCancel: Handler = storeVerb(
  "question cancel",
  QUESTION_CANCEL_OPTIONS,
  (context, values) =>
    storeQuestionCancel(context, required(values, "id"), required(values, "reason")),
);

export const questionList: Handler = storeVerb(
  "question list",
  QUESTION_LIST_OPTIONS,
  (context, values) => {
    const states = state<QuestionState>(values, QUESTION_STATES);
    return storeQuestionList(context, {
      addresses: addresses(values),
      ...(states === undefined ? {} : { states }),
    });
  },
);

export const holdSet: Handler = storeVerb(
  "hold set",
  HOLD_SET_OPTIONS,
  (context, values, [target]) =>
    storeHoldSet(context, {
      reason: required(values, "reason"),
      // A work target always names its app: a bare slug is an address.
      target: target!.includes(":") ? workReference(context, target!) : wellFormedAddress(target!),
      ...optional("id", text(values, "id")),
    }),
  1,
);

export const holdRelease: Handler = storeVerb(
  "hold release",
  HOLD_RELEASE_OPTIONS,
  (context, values) => storeHoldRelease(context, required(values, "id")),
);

export const holdList: Handler = storeVerb("hold list", HOLD_LIST_OPTIONS, (context, values) => {
  const states = state<HoldState>(values, HOLD_STATES);
  return storeHoldList(context, {
    addresses: addresses(values),
    ...(states === undefined ? {} : { states }),
  });
});
