// The `summary` verbs: the closed work files an agent consolidates next, and the deletion after it.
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
import { closeSummary, planSummary, type SummarySelection } from "../work/summarize.ts";
import { isoInstant, text, Usage, type Values, verbFamily } from "./args.ts";
import { workContext } from "./work.ts";
import { selectApp } from "./workJournal.ts";

export const SUMMARY_START_OPTIONS = {
  before: { type: "string" },
  limit: { type: "string" },
} as const;

type Plan = Awaited<ReturnType<typeof planSummary>>;
/** One line per limit of the summaries that is close. */
function warningLines(app: string, warnings: Plan["warnings"]): string[] {
  return warnings.map(({ code, message, path }) =>
    problemLine("warning", fileSubject(app, path), message, code),
  );
}

type Closed = Omit<Awaited<ReturnType<typeof closeSummary>>, "problems"> & {
  readonly problems: readonly Problem[];
};

const LIMIT = /^([1-9][0-9]{0,5})(%?)$/u;

function selection(values: Values): SummarySelection {
  const [before, limit] = [text(values, "before"), text(values, "limit")];
  if ((limit === undefined) === (before === undefined)) {
    throw new Usage("give one of --limit and --before");
  }
  if (before !== undefined) {
    return { before: isoInstant(before, "--before") };
  }
  const [, number, percent] = LIMIT.exec(limit!) ?? [];
  const value = Number(number);
  if (number === undefined || (percent === "%" && value > 100)) {
    throw new Usage("--limit takes 1 to 999999, or 1% to 100%");
  }
  return percent === "%" ? { percent: value } : { count: value };
}

function startText(plan: Plan): string {
  const {
    app,
    bytes,
    directory,
    docs,
    instructions,
    limits,
    remaining,
    summaries,
    summaryBytes,
    waiting,
    warnings,
  } = plan;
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
    `Existing summaries: ${
      summaries.length === 0
        ? "none"
        : `${(summaryBytes / 1024).toFixed(1)} of ${limits.maxTotalKB} KB: ${summaries.join(", ")}`
    }`,
    `Closed work docs that stay: ${remaining}`,
    ...held,
    ...warningLines(app, warnings),
    "",
    ...instructions.trimEnd().split("\n"),
    "",
    ...nextLine(`summary close ${app}, which checks the summaries and deletes these docs`),
  ]);
}

function closeText({ app, deleted, events, problems, warnings }: Closed): string {
  if (problems.length > 0) {
    return textOf([
      ...problems.map(({ code, line, message, path }) =>
        problemLine("error", fileSubject(app, path!, line), message, code),
      ),
      ...warningLines(app, warnings),
      problemCount(
        problems.length,
        warnings.length,
        `the summaries of ${app}; nothing was deleted`,
      ),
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
    ...(deleted.length === 0 && events === null ? [`Nothing to close for ${app}`] : []),
    ...warningLines(app, warnings),
    ...(deleted.length === 0 ? [] : ["Commit the summaries and the deletions together"]),
  ]);
}

const summary = verbFamily(workContext);

export const summaryStart = summary(
  "summary start",
  SUMMARY_START_OPTIONS,
  (context, values, [app]) => {
    const selected = selection(values);
    return planSummary(context, selectApp(context, app), selected);
  },
  startText,
  ["[APP]"],
);

export const summaryClose = summary(
  "summary close",
  {},
  async (context, _values, [app]) => {
    const result = await closeSummary(context, selectApp(context, app));
    return {
      ...result,
      problems: result.problems.map((problem): Problem => ({ ...problem, subject: result.app })),
    };
  },
  closeText,
  ["[APP]"],
  ({ problems }) => (problems.length > 0 ? "problems" : undefined),
);
