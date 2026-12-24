// The `summary` verbs: `start` selects the closed work files that closed first for an agent to
// consolidate into topic summaries, and `close` deletes the files the summaries cover with their
// store records.
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, posix } from "node:path";

import type { SummaryLimits } from "../core/configuration/config.ts";
import { blobAt, readFilesAt, refTip } from "../core/git.ts";
import { withStore } from "../store/context.ts";
import { storeForget } from "../store/maintenance/prune.ts";
import { ReasonedStoreError, StoreError } from "../store/types.ts";
import { readWorkRecords, type WorkRecord } from "../store/work-records/work.ts";
import { CONVENTION_FILE, parseFrontMatter } from "../workfiles/files.ts";
import {
  coveredIds,
  formatCovers,
  parseCovers,
  SUMMARY_DIR,
  SUMMARY_INDEX,
  summaryFiles,
  summaryFindings,
  summaryWarnings,
} from "../workfiles/summaries.ts";
import {
  type App,
  appCheckout,
  appGitFailed,
  defaultBranchRef,
  workDirectory,
  workFilePath,
} from "./apps.ts";
import { isOpen } from "./committed.ts";
import type { WorkContext } from "./context.ts";
import { summaryInstructions } from "./summaryInstructions.ts";
import { worktreeFor } from "./worktree.ts";

/** Which closed work files to summarize: the first `count` or `percent` to close, or those closed before an instant. */
export type SummarySelection =
  { readonly count: number } | { readonly percent: number } | { readonly before: string };

interface ClosedDoc {
  readonly id: string;
  readonly path: string;
  readonly title: string | null;
  readonly text: string;
  /** When the commit that set its present status was made; null when Git shows none. */
  readonly closedAt: string | null;
}

/** The app's work files on its default branch, by ID. */
function committedFiles(context: WorkContext, app: App): Map<string, string> {
  const directory = workDirectory(app);
  let files: Map<string, string>;
  try {
    files = readFilesAt(context.git, appCheckout(app), defaultBranchRef(app), directory);
  } catch (error) {
    throw error instanceof StoreError ? error : appGitFailed(error);
  }
  return new Map(
    [...files]
      .filter(
        ([path]) =>
          path === `${directory}/${basename(path)}` &&
          path.endsWith(".md") &&
          basename(path) !== CONVENTION_FILE,
      )
      .map(([path, text]) => [basename(path, ".md"), text]),
  );
}

const statusOf = (text: string): string | null => {
  const status = parseFrontMatter(text)?.fields.status;
  return typeof status === "string" && status !== "" ? status : null;
};

/**
 * When each work file last got its present status, by ID: the time of the newest commit of the
 * default branch that added the line. One `git log` reads them all.
 */
function closingTimes(
  context: WorkContext,
  app: App,
  statuses: ReadonlyMap<string, string>,
): Map<string, string> {
  const times = new Map<string, string>();
  let log: string;
  try {
    log = context.git(appCheckout(app), [
      "log",
      // A merge counts as one change, at the time it reached the default branch.
      "--first-parent",
      "-m",
      "--format=%x00%cI",
      "-p",
      "-U0",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--dst-prefix=b/",
      "-G^status:",
      defaultBranchRef(app),
      "--",
      `${workDirectory(app)}/`,
    ]);
  } catch (error) {
    throw appGitFailed(error);
  }
  let at = "";
  let id = "";
  for (const line of log.split("\n")) {
    if (line.startsWith("\0")) {
      at = new Date(line.slice(1)).toISOString();
    } else if (line.startsWith("+++ ")) {
      id = basename(line, ".md");
    } else if (line.startsWith("+status:") && !times.has(id)) {
      if (line.slice("+status:".length).trim() === statuses.get(id)) {
        times.set(id, at);
      }
    }
  }
  return times;
}

/** The app's store records by work ID. */
function appRecords(context: WorkContext, app: App): Promise<Map<string, WorkRecord>> {
  return withStore(
    context,
    (store) =>
      new Map(
        [...readWorkRecords(store).values()]
          .filter(({ repository }) => repository === app.id)
          .map((record) => [record.id, record]),
      ),
    { existingOnly: true },
  );
}

/** Whether the store still tracks the item: taken or recorded, and not yet closed. */
const unfinished = (record: WorkRecord | undefined) =>
  record !== undefined && record.finishedAt === null;

const appRoot = (context: WorkContext, app: App) =>
  join(worktreeFor(context, appCheckout(app)), app.within);

export function summaryLimits(context: Pick<WorkContext, "layout">, app: App): SummaryLimits {
  return context.layout.config.apps[app.id]!.summaries;
}

/**
 * The closed work files to summarize now, first closed first, with what the agent needs to write
 * the summaries. A file whose item the store still tracks waits for its `work close`.
 */
export async function planSummary(context: WorkContext, app: App, selection: SummarySelection) {
  const files = committedFiles(context, app);
  const root = appRoot(context, app);
  const covered = coveredIds(root);
  if (
    [...files.keys()].some(
      (id) => covered.has(id) && existsSync(join(root, "docs", "work", `${id}.md`)),
    )
  ) {
    throw new ReasonedStoreError(
      "summaries-unfinished",
      "docs/summaries/README.md covers work files that still exist: run summary close",
    );
  }
  const statuses = new Map(
    [...files].flatMap(([id, text]) => {
      const status = statusOf(text);
      return status === null || isOpen(status) || covered.has(id) ? [] : [[id, status] as const];
    }),
  );
  const records = await appRecords(context, app);
  const waiting = [...statuses.keys()].filter((id) => unfinished(records.get(id))).sort();
  const times = closingTimes(context, app, statuses);
  const closed: ClosedDoc[] = [...statuses.keys()]
    .filter((id) => !waiting.includes(id))
    .map((id) => {
      const text = files.get(id)!;
      const title = parseFrontMatter(text)?.fields.title;
      return {
        closedAt: times.get(id) ?? null,
        id,
        path: join("docs", "work", `${id}.md`),
        text,
        title: typeof title === "string" ? title : null,
      };
    })
    .sort(
      (left, right) =>
        (left.closedAt ?? "").localeCompare(right.closedAt ?? "") || (left.id < right.id ? -1 : 1),
    );
  const selected =
    "before" in selection
      ? closed.filter(({ closedAt }) => (closedAt ?? "") < selection.before)
      : closed.slice(
          0,
          "count" in selection
            ? selection.count
            : Math.ceil((closed.length * selection.percent) / 100),
        );
  const limits = summaryLimits(context, app);
  const covers = formatCovers([...covered, ...selected.map(({ id }) => id)]);
  return {
    app: app.id,
    bytes: selected.reduce((sum, { text }) => sum + Buffer.byteLength(text), 0),
    covers,
    directory: root,
    docs: selected.map(({ closedAt, id, path, title }) => ({ closedAt, id, path, title })),
    instructions: selected.length === 0 ? null : summaryInstructions(limits, covers),
    limits,
    remaining: closed.length - selected.length,
    schema: 1,
    summaries: summaryFiles(root).map((name) => join(SUMMARY_DIR, name)),
    summaryBytes: summaryFiles(root).reduce(
      (sum, name) => sum + statSync(join(root, SUMMARY_DIR, name)).size,
      0,
    ),
    waiting,
    // A limit already exceeded has to be raised before the agent starts, like one nearly reached.
    warnings: [
      ...summaryFindings(limits, root).filter(({ code }) => code.endsWith("-too-large")),
      ...summaryWarnings(limits, root),
    ],
  };
}

interface SummaryProblem {
  readonly path: string;
  readonly line?: number;
  readonly code: string;
  readonly message: string;
}

/** Each Markdown link outside `gone` that points at one of its files, by path or repository URL. */
function linksTo(context: WorkContext, app: App, gone: ReadonlySet<string>): SummaryProblem[] {
  const top = worktreeFor(context, appCheckout(app));
  const deleted = new Map([...gone].map((id) => [workFilePath(app, id), id]));
  const listing = context.git(top, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    "*.md",
  ]);
  return [...new Set(listing.split("\0"))]
    .filter((path) => path !== "" && !deleted.has(path) && existsSync(join(top, path)))
    .sort()
    .flatMap((path) =>
      readFileSync(join(top, path), "utf8")
        .split("\n")
        .flatMap((text, index) =>
          [...text.matchAll(/(?:\]\(|^\s{0,3}\[[^\]]+\]:\s*)<?([^\s)>]+)/gu)].flatMap(
            ([, link = ""]) => {
              const target = link.replace(/[#?].*$/u, "");
              const found = /^[a-z][a-z0-9+.-]*:/iu.test(target)
                ? [...deleted].find(([file]) => target.endsWith(`/${file}`))?.[1]
                : deleted.get(posix.normalize(posix.join(dirname(path), target)));
              return found === undefined
                ? []
                : [
                    {
                      code: "summarized-linked",
                      line: index + 1,
                      message: `links to ${found}, which is about to be deleted: name the ID without a link`,
                      path,
                    },
                  ];
            },
          ),
        ),
    );
}

/** The work IDs the summaries on the app's default branch cover. */
export function committedCovers(context: Pick<WorkContext, "git">, app: App): Set<string> {
  const checkout = appCheckout(app);
  const path = posix.join(app.within, "docs", "summaries", SUMMARY_INDEX);
  try {
    const tip = refTip(context.git, checkout, defaultBranchRef(app));
    const text = tip === undefined ? undefined : blobAt(context.git, checkout, tip, path);
    return (text == null ? null : parseCovers(text)) ?? new Set();
  } catch (error) {
    throw appGitFailed(error);
  }
}

/**
 * `summary close`: check the summaries, then delete the work files they cover from the worktree and
 * the store records of the covered items. Any problem deletes nothing. A repeat does what remains.
 */
export async function closeSummary(context: WorkContext, app: App) {
  const root = appRoot(context, app);
  const files = committedFiles(context, app);
  const covered = coveredIds(root);
  const file = (id: string) => join(root, "docs", "work", `${id}.md`);
  const present = [...covered].filter((id) => existsSync(file(id)));
  const records = await appRecords(context, app);
  const limits = summaryLimits(context, app);
  const problems: SummaryProblem[] = [...summaryFindings(limits, root)];
  for (const id of present) {
    const path = join("docs", "work", `${id}.md`);
    const text = files.get(id);
    if (text === undefined || text !== readFileSync(file(id), "utf8")) {
      problems.push({
        code: "summarized-uncommitted",
        message: `differs from ${path} on ${app.branch}, so Git would not keep it`,
        path,
      });
    } else if (isOpen(statusOf(text) ?? "proposed") || unfinished(records.get(id))) {
      problems.push({
        code: "summarized-open",
        message: "is covered by the summaries but is not closed: remove it from covers",
        path,
      });
    }
  }
  if (present.length > 0) {
    problems.push(...linksTo(context, app, new Set(present)));
  }
  const base = {
    app: app.id,
    directory: root,
    schema: 1 as const,
    warnings: summaryWarnings(limits, root),
  };
  if (problems.length > 0) {
    return { ...base, deleted: [], events: null, problems };
  }
  for (const id of present) {
    rmSync(file(id));
  }
  const settled = [...covered].filter((id) => !unfinished(records.get(id)));
  const events =
    settled.length === 0
      ? null
      : await storeForget(context, new Set(settled.map((id) => `${app.id}:${id}`)));
  return { ...base, deleted: present, events, problems };
}
