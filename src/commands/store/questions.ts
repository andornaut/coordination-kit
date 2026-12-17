// The question, hold and decision verbs: `question open|answer|project|cancel|close-legacy|list`,
// `hold set|release|list` and `decision list`. Writes attribute a workspace role and preserve
// record ownership. Selected operations keep the native caller fence. Each prints one JSON object on stdout; a refusal
// prints `coordination-kit: CODE` on stderr and exits 1, and a usage error exits 2. A refused
// `question answer` on a pending question adds a hint that the question still withholds wakes.

import { hostname } from "node:os";
import { parseArgs } from "node:util";

import { EXIT_OK, type Handler } from "../../core/cli/io.ts";
import { registry, roleFilter } from "../../store/context.ts";
import { HOLD_STATES, type HoldState } from "../../store/decisions/policyHolds.ts";
import {
  normalizeOptions,
  QUESTION_STATES,
  type QuestionState,
  RECORD_ID,
} from "../../store/decisions/questions.ts";
import {
  storeDecisionList,
  storeHoldList,
  storeHoldRelease,
  storeHoldSet,
  storePendingQuestionOwner,
  storePolicyHoldRelease,
  storePolicyHoldSet,
  storeQuestionAnswer,
  storeQuestionCancel,
  storeQuestionCloseLegacy,
  storeQuestionList,
  storeQuestionOpen,
  storeQuestionProject,
} from "../../store/decisions/questionService.ts";
import { resolveCaller } from "../../store/sessions/identity.ts";
import { ensure, StoreError } from "../../store/types.ts";
import { parseWorkRef } from "../../work/live.ts";
import { CALLER, callerOf, required, text, Usage, type Values } from "../args.ts";
import { storeContext, storeVerb } from "./context.ts";

const ATTRIBUTION = { ...CALLER, role: { type: "string" } } as const;

function attribution(values: Values) {
  return { ...callerOf(values), ...optional("role", text(values, "role")) };
}

export const QUESTION_OPEN_OPTIONS = {
  ...ATTRIBUTION,
  "depends-on": { multiple: true, type: "string" },
  id: { type: "string" },
  message: { type: "string" },
  option: { multiple: true, type: "string" },
  "option-json": { multiple: true, type: "string" },
  title: { type: "string" },
  work: { type: "string" },
} as const;

export const QUESTION_ANSWER_OPTIONS = {
  ...ATTRIBUTION,
  by: { type: "string" },
  id: { type: "string" },
  supersedes: { type: "string" },
  text: { type: "string" },
  work: { type: "string" },
} as const;

export const QUESTION_PROJECT_OPTIONS = {
  ...ATTRIBUTION,
  id: { type: "string" },
  "store-only": { type: "boolean" },
  work: { type: "string" },
} as const;

export const QUESTION_CANCEL_OPTIONS = {
  ...ATTRIBUTION,
  id: { type: "string" },
  reason: { type: "string" },
} as const;

/** CLEANUP (added 2026-11-25): see `closeLegacyQuestion`. */
export const QUESTION_CLOSE_LEGACY_OPTIONS = {
  ...QUESTION_CANCEL_OPTIONS,
  approval: { type: "string" },
} as const;

export const QUESTION_LIST_OPTIONS = {
  role: { type: "string" },
  state: { type: "string" },
} as const;

export const HOLD_SET_OPTIONS = {
  ...CALLER,
  app: { type: "string" },
  id: { type: "string" },
  owner: { type: "string" },
  reason: { type: "string" },
  role: { type: "string" },
  work: { type: "string" },
} as const;

export const HOLD_RELEASE_OPTIONS = { ...ATTRIBUTION, id: { type: "string" } } as const;

export const POLICY_HOLD_RELEASE_OPTIONS = {
  ...ATTRIBUTION,
  approval: { type: "string" },
  id: { type: "string" },
} as const;

export const POLICY_HOLD_SET_OPTIONS = {
  ...HOLD_SET_OPTIONS,
  approval: { type: "string" },
} as const;

export const HOLD_LIST_OPTIONS = QUESTION_LIST_OPTIONS;

export const DECISION_LIST_OPTIONS = {
  role: { type: "string" },
  work: { type: "string" },
} as const;

function state<T extends string>(values: Values, states: readonly T[]): T[] | undefined {
  const value = text(values, "state");
  if (value === undefined) {
    return undefined;
  }
  if (!(states as readonly string[]).includes(value)) {
    throw new Usage();
  }
  return [value as T];
}

function optional<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, string>);
}

/**
 * Upgrade from msg decide without rewriting receipts. Collect the original, record the visible
 * prompt and choices with question open ID --message UUID --title TEXT --option LABEL ...,
 * then question answer ID --text TEXT for the exact user reply and permitted scope. Only after
 * handling within that scope, reconcile with msg done UUID --question ID.
 */
export const questionOpen: Handler = storeVerb(
  "question open",
  QUESTION_OPEN_OPTIONS,
  (context, values) => {
    const labels = values.option;
    const descriptions = values["option-json"];
    const dependencies = values["depends-on"];
    if (labels !== undefined && descriptions !== undefined) {
      throw new Usage();
    }
    let entries: unknown = labels;
    if (Array.isArray(descriptions)) {
      try {
        entries = descriptions.map((entry) => JSON.parse(entry) as unknown);
      } catch {
        throw new Usage();
      }
    }
    const options = entries === undefined ? undefined : normalizeOptions(entries);
    return storeQuestionOpen(context, attribution(values), {
      ...(Array.isArray(dependencies) ? { dependsOn: dependencies.map(parseWorkRef) } : {}),
      ...optional("message", text(values, "message")),
      title: required(values, "title"),
      ...optional("id", text(values, "id")),
      ...optional("work", text(values, "work")),
      ...(options === undefined ? {} : { options }),
    });
  },
);

/** The positional or flagged ID, read leniently so even a malformed command can name it. */
function questionIdArgument(args: readonly string[]): string | null {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      args: [...args],
      options: QUESTION_ANSWER_OPTIONS,
      strict: false,
    });
    const id = values.id ?? positionals[0];
    return typeof id === "string" && RECORD_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * After any refusal, name the question that is still pending and the role whose send-time wakes
 * its guard withholds, so a failed answer is not mistaken for a closed question.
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
      if (owner !== null) {
        err +=
          `Hint: question ${id} stays pending, and its wake guard withholds send-time wakes ` +
          `to ${owner} until ${owner} answers or cancels it.\n`;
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
    try {
      return await storeQuestionAnswer(
        { ...context, hostname: hostname() },
        attribution(values),
        required(values, "id"),
        {
          text: required(values, "text"),
          ...optional("by", text(values, "by")),
          ...optional("supersedes", text(values, "supersedes")),
          ...optional("work", text(values, "work")),
        },
      );
    } catch (error) {
      // Only `--supersedes` needs a work ID before one is recorded.
      if (error instanceof StoreError && error.code === "question-work-required") {
        throw new Usage(undefined, { kind: "missing", name: "work" });
      }
      throw error;
    }
  }),
);

export const questionProject: Handler = storeVerb(
  "question project",
  QUESTION_PROJECT_OPTIONS,
  (context, values) =>
    storeQuestionProject(
      { ...context, hostname: hostname() },
      attribution(values),
      required(values, "id"),
      text(values, "work"),
      values["store-only"] === true,
    ),
);

export const questionCancel: Handler = storeVerb(
  "question cancel",
  QUESTION_CANCEL_OPTIONS,
  (context, values) =>
    storeQuestionCancel(
      context,
      attribution(values),
      required(values, "id"),
      required(values, "reason"),
    ),
);

/** CLEANUP (added 2026-11-25): see `closeLegacyQuestion`. */
export const questionCloseLegacy: Handler = storeVerb(
  "question close-legacy",
  QUESTION_CLOSE_LEGACY_OPTIONS,
  (context, values) =>
    storeQuestionCloseLegacy(context, attribution(values), {
      approval: required(values, "approval"),
      id: required(values, "id"),
      reason: required(values, "reason"),
    }),
);

export const questionList: Handler = storeVerb(
  "question list",
  QUESTION_LIST_OPTIONS,
  (context, values) => {
    const states = state<QuestionState>(values, QUESTION_STATES);
    return storeQuestionList(context, {
      ...optional("role", text(values, "role")),
      ...(states === undefined ? {} : { states }),
    });
  },
);

function holdTarget(values: Values) {
  const selectors = (["app", "role", "work"] as const).filter((key) => values[key] !== undefined);
  const [kind] = selectors;
  if (!kind || selectors.length !== 1) {
    throw new Usage("choose exactly one of --app, --role or --work");
  }
  return { kind, value: required(values, kind) };
}

export const holdSet: Handler = storeVerb("hold set", HOLD_SET_OPTIONS, (context, values) => {
  const { kind, value } = holdTarget(values);
  const caller = callerOf(values);
  let owner = text(values, "owner");
  if (kind === "role") {
    if (owner !== undefined) {
      throw new Usage("--role already identifies the hold owner");
    }
    if (context.generation || caller.nativeId !== undefined || caller.worker !== undefined) {
      const actor = resolveCaller(registry(context), context.env, caller);
      ensure(actor.role === roleFilter(context, { role: value }).role, "not-owner");
    } else {
      owner = value;
    }
  }
  return storeHoldSet(
    context,
    { ...caller, ...optional("role", owner) },
    {
      id: required(values, "id"),
      reason: required(values, "reason"),
      scope: kind === "role" ? "role" : `${kind}:${value}`,
    },
  );
});

export const holdRelease: Handler = storeVerb(
  "hold release",
  HOLD_RELEASE_OPTIONS,
  (context, values) => storeHoldRelease(context, attribution(values), required(values, "id")),
);

export const policyHoldSet: Handler = storeVerb(
  "hold policy-set",
  POLICY_HOLD_SET_OPTIONS,
  (context, values) => {
    const { kind, value } = holdTarget(values);
    const caller = { ...callerOf(values), ...optional("role", text(values, "owner")) };
    return storePolicyHoldSet(context, caller, {
      approval: required(values, "approval"),
      id: required(values, "id"),
      reason: required(values, "reason"),
      scope: `${kind}:${value}`,
    });
  },
);

export const policyHoldRelease: Handler = storeVerb(
  "hold policy-release",
  POLICY_HOLD_RELEASE_OPTIONS,
  (context, values) =>
    storePolicyHoldRelease(context, attribution(values), {
      approval: required(values, "approval"),
      id: required(values, "id"),
    }),
);

export const holdList: Handler = storeVerb("hold list", HOLD_LIST_OPTIONS, (context, values) => {
  const states = state<HoldState>(values, HOLD_STATES);
  return storeHoldList(context, {
    ...optional("role", text(values, "role")),
    ...(states === undefined ? {} : { states }),
  });
});

export const decisionList: Handler = storeVerb(
  "decision list",
  DECISION_LIST_OPTIONS,
  (context, values) =>
    storeDecisionList(context, {
      ...optional("role", text(values, "role")),
      ...optional("work", text(values, "work")),
    }),
);
