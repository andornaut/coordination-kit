// The `summary` verbs: `start` selects the closed work files that closed first for an agent to
// consolidate into topic summaries, and `close` deletes the files the summaries cover.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, posix } from "node:path";

import type { SummaryLimits } from "../core/configuration/config.ts";
import { withStore } from "../store/context.ts";
import { ReasonedStoreError, StoreError } from "../store/types.ts";
import { readWorkRecords, type WorkRecord } from "../store/work-records/work.ts";
import { checkSummaries } from "../workfiles/check.ts";
import { fieldIds, parseFrontMatter, WORK_DIR } from "../workfiles/files.ts";
import {
  citedIds,
  coveredIds,
  formatCovers,
  mainIndexFindings,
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
import { committedCovers, committedWorkFiles, indexInvalid, isClosed } from "./committed.ts";
import type { WorkContext } from "./context.ts";
import { relink, withoutLinks } from "./relink.ts";
import { summaryInstructions } from "./summaryInstructions.ts";
import { callerWorktree, worktreeFor } from "./worktree.ts";

/** Which closed work files to summarize: those closed before an instant, or the first `count`. */
export type SummarySelection = { readonly before: string } | { readonly count: number };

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
function workFiles(context: WorkContext, app: App): Map<string, string> {
  try {
    return committedWorkFiles(context.git, app);
  } catch (error) {
    throw error instanceof StoreError ? error : appGitFailed(error);
  }
}

const fieldsOf = (text: string) => parseFrontMatter(text)?.fields ?? {};

const statusOf = (text: string): string | null => {
  const { status } = fieldsOf(text);
  return typeof status === "string" && status !== "" ? status : null;
};

/**
 * When each of `files` last got its present status, by ID: the time of the newest commit of the
 * default branch that added the line. One `git log` reads them all.
 */
function closingTimes(
  context: WorkContext,
  app: App,
  files: ReadonlyMap<string, string>,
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
    } else if (
      line.startsWith("+status:") &&
      !times.has(id) &&
      line.slice("+status:".length).trim() === statusOf(files.get(id) ?? "")
    ) {
      times.set(id, at);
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
  join(worktreeFor(callerWorktree(context), appCheckout(app)), app.within);

const summaryLimits = (context: WorkContext, app: App): SummaryLimits =>
  context.layout.config.apps[app.id]!.summaries;

/** The work file of an item, relative to its app. */
const docPath = (id: string) => join(WORK_DIR, `${id}.md`);

/** The closed work files `ids`, first closed first, with the files that name or supersede each. */
function closedDocs(
  files: ReadonlyMap<string, string>,
  times: ReadonlyMap<string, string>,
  ids: readonly string[],
): ClosedDoc[] {
  const others = [...files].map(([id, text]) => ({
    cited: new Set(citedIds(text)),
    id,
    supersedes: fieldIds(fieldsOf(text).supersedes),
  }));
  return ids
    .map((id) => {
      const { title } = fieldsOf(files.get(id)!);
      const closedAt = times.get(id) ?? null;
      const named = others.filter(
        (other) =>
          other.id !== id &&
          other.cited.has(id) &&
          (!times.has(other.id) || times.get(other.id)! > (closedAt ?? "")),
      );
      return {
        closedAt,
        id,
        namedBy: named.map((other) => other.id).sort(),
        path: docPath(id),
        supersededBy: others
          .filter(({ supersedes }) => supersedes.includes(id))
          .map((other) => other.id)
          .sort(),
        title: typeof title === "string" ? title : null,
      };
    })
    .sort(
      (left, right) =>
        (left.closedAt ?? "").localeCompare(right.closedAt ?? "") || (left.id < right.id ? -1 : 1),
    );
}

/**
 * `summary start`: the closed work files to summarize now, first closed first, with what the agent
 * needs to write the summaries, and the index that covers them. While covered files still exist, it
 * resumes with those instead of the selection. A file whose item the store still tracks waits for
 * its `work close`, and so does one that supersedes such an item, whose close needs it.
 */
export async function startSummary(context: WorkContext, app: App, selection: SummarySelection) {
  const files = workFiles(context, app);
  const root = appRoot(context, app);
  const covered = coveredIds(root);
  if (covered === null) {
    throw indexInvalid(`in ${root}`);
  }
  const records = await appRecords(context, app);
  const present = (id: string) => existsSync(join(root, docPath(id)));
  const waits = (id: string) => files.has(id) && unfinished(records.get(id));
  const closedFiles = new Map([...files].filter(([, text]) => isClosed(statusOf(text))));
  const closed = [...closedFiles.keys()].filter((id) => !covered.has(id) || present(id));
  const waiting = closed.filter(
    (id) => waits(id) || fieldIds(fieldsOf(files.get(id)!).supersedes).some(waits),
  );
  const docs = closedDocs(
    files,
    closingTimes(context, app, closedFiles),
    closed.filter((id) => !waiting.includes(id)),
  );
  const pending = docs.filter(({ id }) => covered.has(id));
  const resumed = pending.length > 0;
  const matching =
    "count" in selection
      ? docs.slice(0, selection.count)
      : docs.filter(({ closedAt }) => (closedAt ?? "") < selection.before);
  const size = ({ id }: ClosedDoc) => Buffer.byteLength(files.get(id)!);
  let used = 0;
  const cut = matching.findIndex((doc) => (used += size(doc)) > MAX_RUN_BYTES);
  // A file larger than a run still gets one.
  const selected = resumed ? pending : matching.slice(0, cut === -1 ? undefined : Math.max(cut, 1));
  const absent = selected.find(({ id }) => !present(id));
  if (absent !== undefined) {
    throw new ReasonedStoreError(
      "work-file-missing",
      `${absent.path} is on ${app.branch} but not in ${root}: merge ${app.branch} there first`,
    );
  }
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
    firstClosedAt: docs.find(({ closedAt }) => closedAt !== null)?.closedAt ?? null,
    instructions: selected.length === 0 ? null : summaryInstructions(limits),
    limits,
    // The selection of the run it resumes is not recorded.
    postponed: resumed ? null : matching.length - selected.length,
    remaining: docs.length - selected.length,
    resumed,
    schema: 1,
    summaries: sizes.files.map(({ path }) => path),
    summaryBytes: sizes.total,
    waiting: waiting.sort(),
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

/** The summary that cites each work ID, with its path in the repository. */
function summaryHomes(app: App, root: string) {
  return new Map(
    summaryFiles(root).flatMap((name) => {
      const text = readFileSync(join(root, SUMMARY_DIR, name), "utf8");
      const home = { path: posix.join(app.within, SUMMARY_DIR, name), title: summaryTitle(text) };
      return citedIds(text).map((id) => [id, home] as const);
    }),
  );
}

/**
 * `summary close`: write the index of the summaries and check them, then delete the work files they
 * cover from the worktree and the links to them. With any problem it deletes nothing. A repeat does
 * what remains. `uncited` are the IDs the agent vouches for: nothing in them holds that no summary
 * states.
 */
export async function closeSummary(
  hostname: string,
  context: WorkContext,
  app: App,
  uncited: ReadonlySet<string>,
) {
  const root = appRoot(context, app);
  const files = workFiles(context, app);
  const covered = coveredIds(root) ?? new Set();
  const file = (id: string) => join(root, docPath(id));
  const present = [...covered].filter((id) => existsSync(file(id)));
  const records = await appRecords(context, app);
  const limits = summaryLimits(context, app);
  if (present.length > 0) {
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
  // An earlier run that is not committed yet replaced the links to the files it deleted.
  const gone = new Set([...covered].filter((id) => !present.includes(id)));
  for (const id of covered) {
    const path = docPath(id);
    const text = files.get(id);
    if (
      present.includes(id) &&
      withoutLinks(gone, text ?? "") !== withoutLinks(gone, readFileSync(file(id), "utf8"))
    ) {
      problems.push({
        code: "summarized-uncommitted",
        message: `differs from ${path} on ${app.branch}, so Git would not keep it`,
        path,
      });
    } else if (text !== undefined && (!isClosed(statusOf(text)) || unfinished(records.get(id)))) {
      problems.push({
        code: "summarized-open",
        message: "is covered by the summaries but is not closed: remove it from covers",
        path,
      });
    }
  }
  const homes = summaryHomes(app, root);
  const unread = present.filter((id) => !homes.has(id) && !uncited.has(id));
  if (unread.length > 0) {
    const ids = formatCovers(unread);
    problems.push({
      code: "summarized-uncited",
      message:
        `no summary cites ${ids}: read them again and add what still holds, or confirm that ` +
        `nothing is lost with --uncited "${ids}"`,
      path: SUMMARY_DIR,
    });
  }
  const base = {
    app: app.id,
    directory: root,
    schema: 1 as const,
    warnings: summaryWarnings(limits, summarySizes(root)),
  };
  if (problems.length > 0) {
    return { ...base, deleted: [], problems, relinked: [] };
  }
  const top = worktreeFor(callerWorktree(context), appCheckout(app));
  const deleting = new Map(present.map((id) => [workFilePath(app, id), id]));
  const index = posix.join(app.within, SUMMARY_DIR, SUMMARY_INDEX);
  const relinked =
    present.length === 0 ? [] : relink(context.git, app.branch, deleting, homes, index, top);
  for (const { path, text } of relinked) {
    writeFileSync(join(top, path), text);
  }
  for (const id of present) {
    rmSync(file(id));
  }
  return { ...base, deleted: present, problems, relinked: relinked.map(({ path }) => path) };
}
