// The `summary` verbs: the closed work files an agent consolidates next, and the deletion after it.
import { hostname } from "node:os";
import { join } from "node:path";

import { itemName } from "../core/address.ts";
import {
  counted,
  fileSubject,
  nextLine,
  oneLine,
  problemCount,
  problemLine,
  textOf,
} from "../core/cli/text.ts";
import type { WorkContext } from "../work/context.ts";
import { selectProject } from "../work/projects.ts";
import { closeSummary, startSummary, type SummarySelection } from "../work/summarize.ts";
import { formatCovers, parseIds, SUMMARY_DIR, SUMMARY_INDEX } from "../workfiles/summaries.ts";
import { isoInstant, text, Usage, type Values, verbFamily } from "./args.ts";
import { workContext } from "./workContext.ts";

export const SUMMARY_START_OPTIONS = {
  before: { type: "string" },
  limit: { type: "string" },
} as const;

export const SUMMARY_CLOSE_OPTIONS = { uncited: { type: "string" } } as const;

type Plan = Awaited<ReturnType<typeof startSummary>>;
type Closed = Awaited<ReturnType<typeof closeSummary>>;

/** One line per limit that is close or, in `summary start`, exceeded. */
function warningLines(project: string, warnings: Plan["warnings"]): string[] {
  return warnings.map(({ code, message, path }) =>
    problemLine("warning", fileSubject(project, path), message, code),
  );
}

function selection(values: Values): SummarySelection {
  const [before, limit] = [text(values, "before"), text(values, "limit")];
  if ((limit === undefined) === (before === undefined)) {
    throw new Usage("give one of --before and --limit");
  }
  if (before !== undefined) {
    return { before: isoInstant(before, "--before") };
  }
  if (!/^[1-9][0-9]{0,5}$/u.test(limit!)) {
    throw new Usage("--limit takes 1 to 999999");
  }
  return { count: Number(limit) };
}

const itemNames = (project: string, ids: readonly string[]) =>
  ids.map((id) => itemName(project, id)).join(", ");

const noted = (relation: string, project: string, ids: readonly string[]) =>
  ids.length === 0 ? "" : ` (${relation} ${itemNames(project, ids)})`;

const index = join(SUMMARY_DIR, SUMMARY_INDEX);

function startText(plan: Plan): string {
  const {
    bytes,
    directory,
    docs,
    firstClosedAt,
    instructions,
    limits,
    postponed,
    project,
    remaining,
    resumed,
    summaries,
    summaryBytes,
    waiting,
    warnings,
  } = plan;
  const held =
    waiting.length === 0
      ? []
      : [
          `Left out until work close records them or what they supersede: ${itemNames(project, waiting)}`,
        ];
  const stay = `Closed work files that stay: ${remaining}`;
  if (instructions === null) {
    return textOf([
      `No closed work files of ${project} to summarize`,
      ...(remaining > 0
        ? [`${stay}; the first closed on ${firstClosedAt?.slice(0, 10) ?? "an unknown date"}`]
        : []),
      ...held,
    ]);
  }
  return textOf([
    ...(resumed
      ? [
          "Resuming the summary start that is not closed yet, whose selection may hold more files",
          `To drop a work file from it, remove its ID from covers in ${index}; ` +
            "delete the index, not the work file, when no ID is left",
        ]
      : []),
    `${counted(docs.length, "closed work file")} of ${project} to summarize, ` +
      `${Math.ceil(bytes / 1024)} KB, first closed first`,
    ...docs.map(({ closedAt, namedBy, path, supersededBy, title }) =>
      [
        `- ${path}, closed ${closedAt?.slice(0, 10) ?? "at an unknown time"}: `,
        oneLine(title ?? ""),
        noted("superseded by", project, supersededBy),
        noted(
          "named later by",
          project,
          namedBy.filter((id) => !supersededBy.includes(id)),
        ),
      ].join(""),
    ),
    `Directory: ${directory}`,
    ...(resumed ? [] : [`Wrote ${index}, which now covers these work files`]),
    `Existing summaries: ${
      summaries.length === 0
        ? "none"
        : `${(summaryBytes / 1024).toFixed(1)} of ${limits.maxTotalKB} KB: ${summaries.join(", ")}`
    }`,
    ...(postponed === null || postponed === 0
      ? []
      : [
          `Left for the next run: ${postponed}. After summary close, run ` +
            `summary start ${project} --limit ${postponed}; one commit can hold all runs`,
        ]),
    stay,
    ...held,
    ...warningLines(project, warnings),
    ...nextLine(
      `summary close ${project}, which checks the summaries and deletes these work files`,
    ),
    "",
    "For agents:",
    ...instructions.trimEnd().split("\n"),
  ]);
}

function closeText({ deleted, directory, problems, project, relinked, warnings }: Closed): string {
  if (problems.length > 0) {
    return textOf([
      ...problems.map(({ code, line, message, path }) =>
        problemLine("error", fileSubject(project, path, line), message, code),
      ),
      ...warningLines(project, warnings),
      problemCount(
        problems.length,
        warnings.length,
        `the summaries of ${project}; nothing was deleted`,
      ),
    ]);
  }
  return textOf([
    ...(deleted.length === 0
      ? []
      : [
          `Deleted ${counted(deleted.length, "work file").toLowerCase()} of ${project}: ${formatCovers(deleted)}`,
        ]),
    ...(relinked.length === 0
      ? []
      : [
          `Replaced the links to them in ${relinked.join(", ")}: read the changed lines with git diff ` +
            "and, except in work files, reword each link text that promises more than the summary holds",
        ]),
    ...(deleted.length === 0
      ? [
          `Nothing to close for ${project}: ${join(directory, index)} ` +
            "covers no work file that still exists",
        ]
      : []),
    ...warningLines(project, warnings),
    ...(deleted.length === 0
      ? []
      : [
          "Run the formatter and docs checks that the project documents. Once the user has read the " +
            "summaries, commit them and the deletions together",
        ]),
  ]);
}

const summary = verbFamily(workContext);

const projectOf = ({ cwd, git, projects }: WorkContext, name: string | undefined) =>
  selectProject(git, projects, cwd, name);

export const summaryStart = summary(
  "summary start",
  SUMMARY_START_OPTIONS,
  (context, values, [project]) => {
    const selected = selection(values);
    return startSummary(context, projectOf(context, project), selected);
  },
  startText,
  ["[PROJECT]"],
);

export const summaryClose = summary(
  "summary close",
  SUMMARY_CLOSE_OPTIONS,
  async (context, values, [project]) => {
    const given = text(values, "uncited");
    const uncited = given === undefined ? new Set<string>() : parseIds(given);
    if (uncited === null) {
      throw new Usage("--uncited takes work IDs and ranges, such as ck-0001 to ck-0004, ck-0009");
    }
    const result = await closeSummary(hostname(), context, projectOf(context, project), uncited);
    const named = <P extends object>(problem: P) => ({ ...problem, subject: result.project });
    return {
      ...result,
      problems: result.problems.map(named),
      warnings: result.warnings.map(named),
    };
  },
  closeText,
  ["[PROJECT]"],
  ({ problems }) => (problems.length > 0 ? "problems" : undefined),
);
