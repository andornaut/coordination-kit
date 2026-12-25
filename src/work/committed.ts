// An app's work files and summaries as committed on its default branch, read without touching the
// working tree.
import { basename, posix } from "node:path";

import { blobAt, type GitRunner, readFilesAt, refTip } from "../core/git.ts";
import { ReasonedStoreError, StoreError } from "../store/types.ts";
import {
  CONVENTION_FILE,
  fieldIds,
  type FrontMatterValue,
  OPEN_STATUSES,
  parseFrontMatter,
  STATUSES,
} from "../workfiles/files.ts";
import { parseCovers, SUMMARY_DIR, SUMMARY_INDEX } from "../workfiles/summaries.ts";
import {
  type App,
  appCheckout,
  appGitFailed,
  defaultBranchRef,
  workDirectory,
  workFilePath,
} from "./apps.ts";
import { errorText, failureReason } from "./failure.ts";

export interface MainWorkFile {
  readonly path: string;
  readonly fields: Readonly<Record<string, FrontMatterValue>>;
  readonly text: string;
  readonly status: string | null;
  readonly title: string | null;
}

/**
 * `<app path>/docs/work/<id>.md` as committed on the checkout's default branch, or null when the
 * checkout cannot be read, the branch has no commit or it has no such path. A path that is not a
 * regular file, a file without valid front matter or naming another ID, and a Git failure reading
 * it are `work-file-invalid`, whose reason names the cause.
 */
export function readMainWorkFile(git: GitRunner, app: App, id: string): MainWorkFile | null {
  const path = workFilePath(app, id);
  if (app.checkout === null) {
    return null;
  }
  const ref = defaultBranchRef(app);
  const invalid = (reason: string) =>
    new ReasonedStoreError("work-file-invalid", failureReason(`${path} on ${ref}: ${reason}`));
  let text: string | undefined | null;
  try {
    // An unborn or absent default branch holds no work files.
    const tip = refTip(git, app.checkout, ref);
    text = tip === undefined ? undefined : blobAt(git, app.checkout, tip, path);
  } catch (error) {
    if (error instanceof StoreError) {
      throw error;
    }
    throw invalid(errorText(error));
  }
  if (text === undefined) {
    return null;
  }
  if (text === null) {
    throw invalid("not a regular file");
  }
  const parsed = parseFrontMatter(text);
  if (parsed === null) {
    throw invalid("no front matter");
  }
  if (parsed.problems.length > 0) {
    throw invalid(parsed.problems.join("; "));
  }
  const { fields } = parsed;
  const value = (key: string) => (typeof fields[key] === "string" ? fields[key] : null);
  if (value("id") !== id) {
    throw invalid(`id is ${value("id") ?? "missing"}, not ${id}`);
  }
  return { fields, path, status: value("status"), text, title: value("title") };
}

/** Whether a work file's status is one of an open item. */
export function isOpen(status: string | null | undefined): boolean {
  return (OPEN_STATUSES as readonly (string | null | undefined)[]).includes(status);
}

/** Whether a work file's status is a valid one of a closed item. */
export function isClosed(status: string | null): boolean {
  return (STATUSES as readonly (string | null)[]).includes(status) && !isOpen(status);
}

/**
 * The text of each work file on the app's default branch, by file name without `.md`, from one Git
 * call. Subdirectories hold index pages, not work files.
 */
export function committedWorkFiles(git: GitRunner, app: App): Map<string, string> {
  const directory = workDirectory(app);
  const files = readFilesAt(git, appCheckout(app), defaultBranchRef(app), directory);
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

/**
 * The work files on the app's local default branch whose `supersedes` (one ID or a list) names `id`, in ID
 * order. One `git grep` for the ID narrows the candidates, which are then parsed. The item's own
 * file always matches, so a failing grep is a checkout error.
 */
export function mainSuccessors(git: GitRunner, app: App, id: string): string[] {
  const branch = defaultBranchRef(app);
  const prefix = `${branch}:`;
  const directory = `${workDirectory(app)}/`;
  let listing: string;
  try {
    listing = git(app.checkout!, ["grep", "-z", "-l", "-F", "-e", id, branch, "--", directory]);
  } catch (error) {
    throw appGitFailed(error);
  }
  const stems = listing
    .split("\0")
    .filter((name) => name.startsWith(prefix))
    .map((name) => name.slice(prefix.length))
    .filter((path) => path.startsWith(directory))
    .map((path) => path.slice(directory.length))
    .filter((name) => /^[^/]+\.md$/.test(name) && name !== CONVENTION_FILE)
    .map((name) => name.slice(0, -".md".length))
    .filter((stem) => stem !== id);
  return stems
    .filter((stem) => {
      const file = readMainWorkFile(git, app, stem);
      return file !== null && fieldIds(file.fields.supersedes).includes(id);
    })
    .sort();
}

/**
 * The released commit of a done item: the newest commit on the default branch that set the status of
 * its work file at `path` to `done`. With a remote, the remote-tracking branch must contain it.
 */
export function releasedCommit(git: GitRunner, app: App, path: string): string {
  const checkout = app.checkout!;
  const branch = defaultBranchRef(app);
  let sha: string;
  try {
    sha = git(checkout, ["log", "-1", "--format=%H", "-G", "^status: *done", branch, "--", path]);
  } catch (error) {
    throw appGitFailed(error);
  }
  sha = sha.trim();
  if (sha === "") {
    throw new ReasonedStoreError(
      "work-merge-unobserved",
      "commit status: done in the work file on the default branch",
    );
  }
  if (app.remote !== null) {
    try {
      git(checkout, [
        "merge-base",
        "--is-ancestor",
        sha,
        `refs/remotes/${app.remote}/${app.branch}`,
      ]);
    } catch {
      throw new ReasonedStoreError("work-not-pushed", "push the default branch, then retry");
    }
  }
  return sha;
}

/** An index without a valid `covers` hides which work IDs are taken, so it never reads as empty. */
export function indexInvalid(where: string): ReasonedStoreError {
  return new ReasonedStoreError(
    "summary-index-invalid",
    `covers in docs/summaries/README.md ${where} is invalid: correct it or restore it from Git`,
  );
}

/** The work IDs the summaries on the app's default branch cover; null if their index is invalid. */
export function committedCovers(git: GitRunner, app: App): Set<string> | null {
  const checkout = appCheckout(app);
  const path = posix.join(app.within, SUMMARY_DIR, SUMMARY_INDEX);
  try {
    const tip = refTip(git, checkout, defaultBranchRef(app));
    const text = tip === undefined ? undefined : blobAt(git, checkout, tip, path);
    return text == null ? new Set() : parseCovers(text);
  } catch (error) {
    throw appGitFailed(error);
  }
}

/**
 * Whether the summaries on an app's default branch cover an item, read once per app. An app whose
 * summaries cannot be read covers nothing, so its records stay listed.
 */
export function summarizedItems(git: GitRunner): (app: App, id: string) => boolean {
  const read = (app: App): ReadonlySet<string> => {
    try {
      return committedCovers(git, app) ?? new Set();
    } catch {
      return new Set();
    }
  };
  const covers = new Map<string, ReadonlySet<string>>();
  return (app, id) => {
    const covered = covers.get(app.id) ?? read(app);
    covers.set(app.id, covered);
    return covered.has(id);
  };
}
