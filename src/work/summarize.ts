// The `summary` verbs: `start` selects the closed work files that closed first for an agent to
// consolidate into topic summaries, and `close` deletes the files the summaries cover with their
// store records.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, posix } from "node:path";

import type { SummaryLimits } from "../core/configuration/config.ts";
import { readFilesAt } from "../core/git.ts";
import { withStore } from "../store/context.ts";
import { storeForget } from "../store/maintenance/prune.ts";
import { StoreError } from "../store/types.ts";
import { readWorkRecords, type WorkRecord } from "../store/work-records/work.ts";
import { checkSummaries } from "../workfiles/check.ts";
import { CONVENTION_FILE, fieldIds, parseFrontMatter, WORK_DIR } from "../workfiles/files.ts";
import {
  citedIds,
  coveredIds,
  formatCovers,
  mainIndexFindings,
  stampUpdated,
  SUMMARY_DIR,
  SUMMARY_INDEX,
  summaryFiles,
  summarySizeFindings,
  summarySizes,
  summaryTitle,
  summaryWarnings,
  writeIndex,
} from "../workfiles/summaries.ts";
import {
  type App,
  appCheckout,
  appGitFailed,
  defaultBranchRef,
  workDirectory,
  workFilePath,
} from "./apps.ts";
import { committedCovers, indexInvalid, isOpen } from "./committed.ts";
import type { WorkContext } from "./context.ts";
import { relink } from "./relink.ts";
import { summaryInstructions } from "./summaryInstructions.ts";
import { worktreeFor } from "./worktree.ts";

/**
 * Which closed work files to summarize: the first `count` or `percent` to close, or those closed
 * before an instant.
 */
export type SummarySelection =
  { readonly count: number } | { readonly percent: number } | { readonly before: string };

/** The most work files one run takes, in bytes, so an agent can read them all and still write. */
const MAX_RUN_BYTES = 80 * 1024;

interface ClosedDoc {
  readonly id: string;
  readonly path: string;
  readonly title: string | null;
  /** When the commit that set its present status was made; null when Git shows none. */
  readonly closedAt: string | null;
  /** The work files that name it and closed later or not yet: one of them may have changed it. */
  readonly namedBy: readonly string[];
  /** The work files whose `supersedes` names it. */
  readonly supersededBy: readonly string[];
}

/** The text of each of the app's work files on its default branch, by ID. */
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

/** The date of today in the time zone of this machine, as the commit beside it shows it. */
const today = () => new Date().toLocaleDateString("sv-SE");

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

const summaryLimits = (context: WorkContext, app: App): SummaryLimits =>
  context.layout.config.apps[app.id]!.summaries;

/** The work file of an item, relative to its app. */
const docPath = (id: string) => join(WORK_DIR, `${id}.md`);

/**
 * `summary start`: the closed work files to summarize now, first closed first, with what the agent
 * needs to write the summaries, and the index that covers them. While covered files still exist, it
 * resumes with those instead of the selection. A file whose item the store still tracks waits for
 * its `work close`.
 */
export async function startSummary(context: WorkContext, app: App, selection: SummarySelection) {
  const files = committedFiles(context, app);
  const root = appRoot(context, app);
  const covered = coveredIds(root);
  if (covered === null) {
    throw indexInvalid(`in ${root}`);
  }
  const pending = new Set(
    [...files.keys()].filter((id) => covered.has(id) && existsSync(join(root, docPath(id)))),
  );
  const statuses = new Map(
    [...files].flatMap(([id, text]) => {
      const status = statusOf(text);
      return status === null || isOpen(status) || (covered.has(id) && !pending.has(id))
        ? []
        : [[id, status] as const];
    }),
  );
  const records = await appRecords(context, app);
  const waiting = [...statuses.keys()].filter((id) => unfinished(records.get(id))).sort();
  const times = closingTimes(context, app, statuses);
  const named = new Map([...files].map(([id, text]) => [id, new Set(citedIds(text))]));
  const superseding = new Map(
    [...files].map(([id, text]) => [
      id,
      new Set(fieldIds(parseFrontMatter(text)?.fields.supersedes)),
    ]),
  );
  /** Whether `other` closed after `id`, or has not closed. */
  const later = (id: string, other: string) =>
    !times.has(other) || times.get(other)! > (times.get(id) ?? "");
  const closed: ClosedDoc[] = [...statuses.keys()]
    .filter((id) => !unfinished(records.get(id)))
    .map((id) => {
      const title = parseFrontMatter(files.get(id)!)?.fields.title;
      return {
        closedAt: times.get(id) ?? null,
        id,
        namedBy: [...named]
          .filter(([other, cited]) => other !== id && cited.has(id) && later(id, other))
          .map(([other]) => other)
          .sort(),
        path: docPath(id),
        supersededBy: [...superseding]
          .filter(([, targets]) => targets.has(id))
          .map(([other]) => other)
          .sort(),
        title: typeof title === "string" ? title : null,
      };
    })
    .sort(
      (left, right) =>
        (left.closedAt ?? "").localeCompare(right.closedAt ?? "") || (left.id < right.id ? -1 : 1),
    );
  const fresh = closed.filter(({ id }) => !pending.has(id));
  const resumed = pending.size > 0;
  const matching =
    "before" in selection
      ? fresh.filter(({ closedAt }) => (closedAt ?? "") < selection.before)
      : resumed
        ? []
        : fresh.slice(
            0,
            "count" in selection
              ? selection.count
              : Math.ceil((fresh.length * selection.percent) / 100),
          );
  const size = ({ id }: ClosedDoc) => Buffer.byteLength(files.get(id)!);
  let used = 0;
  const cut = matching.findIndex((doc) => (used += size(doc)) > MAX_RUN_BYTES);
  // A file larger than a run still gets one.
  const run = cut === -1 ? matching : matching.slice(0, Math.max(cut, 1));
  const selected = resumed ? closed.filter(({ id }) => pending.has(id)) : run;
  const limits = summaryLimits(context, app);
  const sizes = summarySizes(root);
  if (selected.length > 0 && !resumed) {
    writeIndex(new Set([...covered, ...selected.map(({ id }) => id)]), root);
  }
  return {
    app: app.id,
    bytes: selected.reduce((sum, doc) => sum + size(doc), 0),
    directory: root,
    docs: selected,
    firstClosedAt: fresh.find(({ closedAt }) => closedAt !== null)?.closedAt ?? null,
    instructions: selected.length === 0 ? null : summaryInstructions(limits),
    limits,
    postponed: matching.length - (resumed ? 0 : selected.length),
    remaining: resumed ? fresh.length : fresh.length - selected.length,
    resumed,
    schema: 1,
    summaries: sizes.files.map(({ path }) => path),
    summaryBytes: sizes.total,
    waiting,
    // An exceeded limit only warns here: the agent settles it with the user before it writes.
    warnings: [
      ...(selected.length > 0 ? mainIndexFindings(root) : []),
      ...summarySizeFindings(limits, sizes),
      ...summaryWarnings(limits, sizes),
    ],
  };
}

interface SummaryProblem {
  readonly path: string;
  readonly line?: number;
  readonly code: string;
  readonly message: string;
}

/** The text of each summary, by path relative to the app; on the default branch with `committed`. */
function summaryTexts(context: WorkContext, app: App, root: string, committed: boolean) {
  if (!committed) {
    return new Map(
      summaryFiles(root).map((name) => {
        const path = posix.join(SUMMARY_DIR, name);
        return [path, readFileSync(join(root, path), "utf8")];
      }),
    );
  }
  try {
    const directory = posix.join(app.within, SUMMARY_DIR);
    const files = readFilesAt(context.git, appCheckout(app), defaultBranchRef(app), directory);
    return new Map([...files].map(([path, text]) => [posix.relative(app.within, path), text]));
  } catch (error) {
    throw error instanceof StoreError ? error : appGitFailed(error);
  }
}

/**
 * Whether a work file differs from its committed text at most in lines that linked to a file in
 * `gone`: an earlier `summary close` rewrote those, so Git keeps all that matters.
 */
function relinkedOnly(gone: readonly string[], committed: string | undefined, text: string) {
  const [before, after] = [committed?.split("\n"), text.split("\n")];
  return (
    before?.length === after.length &&
    before.every(
      (line, index) => line === after[index] || gone.some((id) => line.includes(`${id}.md`)),
    )
  );
}

/**
 * `summary close`: date the changed summaries, write the index and check both, then delete the work
 * files they cover from the worktree, the links to them and the store records of the covered items.
 * With any problem it deletes nothing. A repeat does what remains. `uncited` are the IDs the agent
 * vouches for: nothing in them holds that no summary states.
 */
export async function closeSummary(
  hostname: string,
  context: WorkContext,
  app: App,
  uncited: ReadonlySet<string>,
) {
  const root = appRoot(context, app);
  const files = committedFiles(context, app);
  const covered = coveredIds(root) ?? new Set();
  const file = (id: string) => join(root, docPath(id));
  const present = new Set([...covered].filter((id) => existsSync(file(id))));
  const records = await appRecords(context, app);
  const limits = summaryLimits(context, app);
  const before = summaryTexts(context, app, root, true);
  if (present.size > 0) {
    for (const [path, text] of summaryTexts(context, app, root, false)) {
      if (before.get(path) !== text || !/^updated:/mu.test(text)) {
        writeFileSync(join(root, path), stampUpdated(today(), text));
      }
    }
    writeIndex(covered, root);
  }
  const problems: SummaryProblem[] = [...checkSummaries(hostname, limits, root)];
  const dropped = [...(committedCovers(context.git, app) ?? [])].filter((id) => !covered.has(id));
  if (dropped.length > 0) {
    problems.push({
      code: "summarized-dropped",
      message: `covers lacks ${formatCovers(dropped)}, which it has on ${app.branch}: put them back`,
      path: join(SUMMARY_DIR, SUMMARY_INDEX),
    });
  }
  // Deleted by an earlier run that is not committed yet.
  const gone = [...covered].filter((id) => !present.has(id));
  for (const id of covered) {
    const path = docPath(id);
    const text = files.get(id);
    if (present.has(id) && !relinkedOnly(gone, text, readFileSync(file(id), "utf8"))) {
      problems.push({
        code: "summarized-uncommitted",
        message: `differs from ${path} on ${app.branch}, so Git would not keep it`,
        path,
      });
    } else if (
      (text !== undefined && isOpen(statusOf(text) ?? "proposed")) ||
      unfinished(records.get(id))
    ) {
      problems.push({
        code: "summarized-open",
        message: "is covered by the summaries but is not closed: remove it from covers",
        path,
      });
    }
  }
  const texts = summaryTexts(context, app, root, false);
  const homes = new Map(
    [...texts].flatMap(([path, text]) =>
      citedIds(text).map(
        (id) => [id, { path: posix.join(app.within, path), title: summaryTitle(text) }] as const,
      ),
    ),
  );
  const cited = [...before].flatMap(([path, text]) =>
    basename(path) === SUMMARY_INDEX ? [] : citedIds(text),
  );
  const lost = (ids: Iterable<string>) =>
    new Set([...ids].filter((id) => !homes.has(id) && !uncited.has(id)));
  const [unread, vanished] = [lost(present), lost(cited)];
  if (present.size > 0 && unread.size + vanished.size > 0) {
    const parts = [
      ...(unread.size === 0 ? [] : [`no summary cites ${formatCovers(unread)}`]),
      ...(vanished.size === 0
        ? []
        : [`the summaries on ${app.branch} cite ${formatCovers(vanished)}, these do not`]),
    ];
    problems.push({
      code: "summarized-uncited",
      message:
        `${parts.join("; ")}: read them again and add what still holds, or confirm that ` +
        `nothing is lost with --uncited "${formatCovers([...unread, ...vanished])}"`,
      path: SUMMARY_DIR,
    });
  }
  const top = worktreeFor(context, appCheckout(app));
  const deleting = new Map([...present].map((id) => [workFilePath(app, id), id]));
  const relinked = present.size === 0 ? [] : relink(context.git, app.branch, deleting, homes, top);
  for (const { left, path } of relinked) {
    problems.push(
      ...left.map(({ id, line }) => ({
        code: "summarized-linked",
        line,
        message: `links to ${id}, which is about to be deleted and no summary cites`,
        path,
      })),
    );
  }
  const base = {
    app: app.id,
    directory: root,
    schema: 1 as const,
    warnings: summaryWarnings(limits, summarySizes(root)),
  };
  if (problems.length > 0) {
    return { ...base, deleted: [], events: null, problems, relinked: [] };
  }
  for (const { path, text } of relinked) {
    writeFileSync(join(top, path), text);
  }
  for (const id of present) {
    rmSync(file(id));
  }
  const events =
    covered.size === 0
      ? null
      : await storeForget(context, new Set([...covered].map((id) => `${app.id}:${id}`)));
  return {
    ...base,
    deleted: [...present],
    events,
    problems,
    relinked: relinked.map(({ path }) => path),
  };
}
