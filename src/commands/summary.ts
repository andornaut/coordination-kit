// The `summary` verbs: the closed work files an agent consolidates next, and the deletion after it.
import { hostname } from "node:os";
import { join } from "node:path";

import {
  counted,
  fileSubject,
  nextLine,
  oneLine,
  problemCount,
  problemLine,
  textOf,
} from "../core/cli/text.ts";
import { closeSummary, startSummary, type SummarySelection } from "../work/summarize.ts";
import { formatCovers, parseIds, SUMMARY_DIR, SUMMARY_INDEX } from "../workfiles/summaries.ts";
import { isoInstant, text, Usage, type Values, verbFamily } from "./args.ts";
import { workContext } from "./work.ts";
import { selectApp } from "./workJournal.ts";

export const SUMMARY_START_OPTIONS = {
  before: { type: "string" },
  limit: { type: "string" },
} as const;

export const SUMMARY_CLOSE_OPTIONS = { uncited: { type: "string" } } as const;

type Plan = Awaited<ReturnType<typeof startSummary>>;
type Closed = Awaited<ReturnType<typeof closeSummary>>;

/** One line per limit that is close or, in `summary start`, exceeded. */
function warningLines(app: string, warnings: Plan["warnings"]): string[] {
  return warnings.map(({ code, message, path }) =>
    problemLine("warning", fileSubject(app, path), message, code),
  );
}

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

const noted = (relation: string, ids: readonly string[]) =>
  ids.length === 0 ? "" : ` (${relation} ${formatCovers(ids)})`;

function startText(plan: Plan): string {
  const {
    app,
    bytes,
    directory,
    docs,
    firstClosedAt,
    instructions,
    limits,
    postponed,
    remaining,
    resumed,
    summaries,
    summaryBytes,
    waiting,
    warnings,
  } = plan;
  const held =
    waiting.length === 0 ? [] : [`Left out until work close records them: ${waiting.join(", ")}`];
  const stay = `Closed work files that stay: ${remaining}`;
  if (instructions === null) {
    return textOf([
      `No closed work files of ${app} to summarize`,
      ...(remaining > 0
        ? [`${stay}; the first closed on ${firstClosedAt?.slice(0, 10) ?? "an unknown date"}`]
        : []),
      ...held,
    ]);
  }
  return textOf([
    ...(resumed ? ["Resuming the summary start that is not closed yet"] : []),
    `${counted(docs.length, "closed work file")} of ${app} to summarize, ` +
      `${Math.ceil(bytes / 1024)} KB, first closed first`,
    ...docs.map(({ closedAt, namedBy, path, supersededBy, title }) =>
      [
        `- ${path}, closed ${closedAt?.slice(0, 10) ?? "at an unknown time"}: `,
        oneLine(title ?? ""),
        noted("superseded by", supersededBy),
        noted(
          "named later by",
          namedBy.filter((id) => !supersededBy.includes(id)),
        ),
      ].join(""),
    ),
    `Directory: ${directory}`,
    ...(resumed
      ? []
      : [`Wrote ${join(SUMMARY_DIR, SUMMARY_INDEX)}, which now covers these work files`]),
    `Existing summaries: ${
      summaries.length === 0
        ? "none"
        : `${(summaryBytes / 1024).toFixed(1)} of ${limits.maxTotalKB} KB: ${summaries.join(", ")}`
    }`,
    ...(postponed === 0
      ? []
      : [
          `Left for the next run: ${postponed}. After summary close, repeat summary start for them; ` +
            "one commit can hold all runs",
        ]),
    stay,
    ...held,
    ...warningLines(app, warnings),
    "",
    ...instructions.trimEnd().split("\n"),
    "",
    ...nextLine(`summary close ${app}, which checks the summaries and deletes these work files`),
  ]);
}

function closeText({
  app,
  deleted,
  directory,
  events,
  problems,
  relinked,
  warnings,
}: Closed): string {
  if (problems.length > 0) {
    return textOf([
      ...problems.map(({ code, line, message, path }) =>
        problemLine("error", fileSubject(app, path, line), message, code),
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
      : [
          `Deleted ${counted(deleted.length, "work file").toLowerCase()} of ${app}: ${formatCovers(deleted)}`,
        ]),
    ...(relinked.length === 0
      ? []
      : [
          `Replaced the links to them in ${relinked.join(", ")}: read the changed lines with git diff ` +
            "and reword each link text that promises more than the summary holds",
        ]),
    ...(events === null
      ? []
      : [
          `Removed ${counted(events.before - events.after, "store event").toLowerCase()} about summarized work`,
        ]),
    ...(deleted.length === 0 && events === null
      ? [
          `Nothing to close for ${app}: ${join(directory, SUMMARY_DIR, SUMMARY_INDEX)} ` +
            "covers no work file that still exists",
        ]
      : []),
    ...warningLines(app, warnings),
    ...(deleted.length === 0
      ? []
      : [
          "Run the formatter and docs checks that the project documents. Once the user has read the " +
            "summaries, commit them and the deletions together",
        ]),
  ]);
}

const summary = verbFamily(workContext);

export const summaryStart = summary(
  "summary start",
  SUMMARY_START_OPTIONS,
  (context, values, [app]) => {
    const selected = selection(values);
    return startSummary(context, selectApp(context, app), selected);
  },
  startText,
  ["[APP]"],
);

export const summaryClose = summary(
  "summary close",
  SUMMARY_CLOSE_OPTIONS,
  async (context, values, [app]) => {
    const given = text(values, "uncited");
    const uncited = given === undefined ? new Set<string>() : parseIds(given);
    if (uncited === null) {
      throw new Usage("--uncited takes work IDs and ranges, such as ck-0001 to ck-0004, ck-0009");
    }
    const result = await closeSummary(hostname(), context, selectApp(context, app), uncited);
    const named = <P extends object>(problem: P) => ({ ...problem, subject: result.app });
    return {
      ...result,
      problems: result.problems.map(named),
      warnings: result.warnings.map(named),
    };
  },
  closeText,
  ["[APP]"],
  ({ problems }) => (problems.length > 0 ? "problems" : undefined),
);
