// `work summarize`: the closed work files an agent consolidates next, and the clean-up after it.
import type { Problem } from "../core/cli/io.ts";
import {
  counted,
  fileSubject,
  nextLine,
  oneLine,
  problemCount,
  problemLine,
  textOf,
} from "../core/cli/text.ts";
import { summarizeFinish, summarizePlan, type SummarySelection } from "../work/summarize.ts";
import { isoInstant, text, Usage, type Values, verbFamily } from "./args.ts";
import { workContext } from "./work.ts";
import { selectApp } from "./workJournal.ts";

export const WORK_SUMMARIZE_OPTIONS = {
  app: { type: "string" },
  before: { type: "string" },
  finish: { type: "boolean" },
} as const;

type Plan = Awaited<ReturnType<typeof summarizePlan>>;
type Finish = Omit<Awaited<ReturnType<typeof summarizeFinish>>, "problems"> & {
  readonly problems: readonly Problem[];
};

const AMOUNT = /^([1-9][0-9]{0,5})(%?)$/u;

function selection(amount: string | undefined, values: Values): SummarySelection {
  const before = text(values, "before");
  if ((amount === undefined) === (before === undefined)) {
    throw new Usage("give one of AMOUNT, --before and --finish");
  }
  if (before !== undefined) {
    return { before: isoInstant(before, "--before") };
  }
  const [, number, percent] = AMOUNT.exec(amount!) ?? [];
  const value = Number(number);
  if (number === undefined || (percent === "%" && value > 100)) {
    throw new Usage("AMOUNT must be a count such as 50, or a percentage such as 50%");
  }
  return percent === "%" ? { percent: value } : { count: value };
}

function planText(plan: Plan): string {
  const { app, bytes, directory, docs, instructions, remaining, summaries, waiting } = plan;
  const held =
    waiting.length === 0 ? [] : [`Left out until work close records them: ${waiting.join(", ")}`];
  if (instructions === null) {
    return textOf([`No closed work docs of ${app} to summarize`, ...held]);
  }
  return textOf([
    `${counted(docs.length, "closed work doc")} of ${app} to summarize, ` +
      `${Math.ceil(bytes / 1024)} KB, first closed first`,
    ...docs.map(
      ({ closedAt, path, title }) =>
        `- ${path}, closed ${closedAt?.slice(0, 10) ?? "at an unknown time"}: ${oneLine(title ?? "")}`,
    ),
    `Directory: ${directory}`,
    `Existing summaries: ${summaries.length === 0 ? "none" : summaries.join(", ")}`,
    `Closed work docs that stay: ${remaining}`,
    ...held,
    "",
    ...instructions.trimEnd().split("\n"),
    "",
    ...nextLine("work summarize --finish, which checks the summaries and deletes these docs"),
  ]);
}

function finishText({ app, deleted, events, next, problems }: Finish): string {
  if (problems.length > 0) {
    return textOf([
      ...problems.map(({ code, line, message, path }) =>
        problemLine("error", fileSubject(app, path!, line), message, code),
      ),
      problemCount(problems.length, 0, `the summaries of ${app}; nothing was deleted`),
    ]);
  }
  return textOf([
    ...(deleted.length === 0
      ? []
      : [`Deleted ${counted(deleted.length, "work doc").toLowerCase()} of ${app}`]),
    ...(events === null
      ? []
      : [
          `Removed ${counted(events.before - events.after, "store event").toLowerCase()} about summarized work`,
        ]),
    ...(deleted.length === 0 && events === null && next === null
      ? [`Nothing left to finish for ${app}`]
      : []),
    ...nextLine(next),
  ]);
}

export const workSummarize = verbFamily(workContext)<Promise<Plan | Finish>>(
  "work summarize",
  WORK_SUMMARIZE_OPTIONS,
  async (context, values, [amount]) => {
    const name = text(values, "app");
    if (values.finish === true) {
      if (amount !== undefined || values.before !== undefined) {
        throw new Usage("--finish takes no AMOUNT or --before");
      }
      const result = await summarizeFinish(context, selectApp(context, name));
      return {
        ...result,
        problems: result.problems.map((problem) => ({ ...problem, subject: result.app })),
      };
    }
    const selected = selection(amount, values);
    return summarizePlan(context, selectApp(context, name), selected);
  },
  (result) => ("problems" in result ? finishText(result) : planText(result)),
  ["[AMOUNT]"],
  (result) => ("problems" in result && result.problems.length > 0 ? "problems" : undefined),
);
