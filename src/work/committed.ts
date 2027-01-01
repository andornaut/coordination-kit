// A project's work files and summaries as committed on its default branch, read without touching
// the working tree.
import { basename, posix } from "node:path";

import { blobAt, GitError, type GitRunner, readFilesAt, refTip } from "../core/git.ts";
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
import { errorText, failureReason } from "./failure.ts";
import {
  defaultBranchRef,
  type Project,
  projectCheckout,
  projectGitFailed,
  projectRemote,
  workDirectory,
  workFilePath,
} from "./projects.ts";

export interface CommittedWorkFile {
  readonly path: string;
  /** The branch whose file counts: the default branch, or the item's own. */
  readonly branch: string;
  readonly fields: Readonly<Record<string, FrontMatterValue>>;
  readonly text: string;
  /**
   * The status that counts. On the item's own branch `done` is still `approved` until the merge, and so
   * is any closed status of an item that the default branch has.
   */
  readonly status: string | null;
  readonly title: string | null;
}

/** `work-file-invalid`: the work file of item `id` on `branch` cannot be read, because of `reason`. */
export function invalidWorkFile(
  project: Project,
  id: string,
  reason: string,
  branch = project.branch,
): ReasonedStoreError {
  const path = workFilePath(project, id);
  return new ReasonedStoreError(
    "work-file-invalid",
    failureReason(`${path} on refs/heads/${branch}: ${reason}`),
  );
}

/**
 * Validate the work-file text committed on `branch`; null names a path that is not a regular file.
 * `onMain` says that the default branch has a work file of the item too.
 */
export function parseWorkFile(
  project: Project,
  id: string,
  text: string | null,
  branch = project.branch,
  onMain = false,
): CommittedWorkFile {
  const invalid = (reason: string) => invalidWorkFile(project, id, reason, branch);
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
  const status = value("status");
  return {
    branch,
    fields,
    path: workFilePath(project, id),
    status:
      branch !== project.branch && (status === "done" || (onMain && isClosed(status)))
        ? "approved"
        : status,
    text,
    title: value("title"),
  };
}

/**
 * `<project path>/docs/work/<id>.md` as committed on the checkout's default branch, or null when
 * the checkout is confirmed unavailable, the branch has no commit or it has no such path. An
 * unexpected resolution failure refuses through `projectCheckout`. A path that is not a regular
 * file, a file without valid front matter or naming another ID, and a Git failure reading it are
 * `work-file-invalid`, whose reason names the cause.
 */
export function readMainWorkFile(
  git: GitRunner,
  project: Project,
  id: string,
): CommittedWorkFile | null {
  if (project.gitFailed === true) {
    projectCheckout(project);
  }
  if (project.checkout === null) {
    return null;
  }
  const checkout = project.checkout;
  const path = workFilePath(project, id);
  const ref = defaultBranchRef(project);
  let text: string | undefined | null;
  try {
    // An unborn or absent default branch holds no work files.
    const tip = refTip(git, checkout, ref);
    text = tip === undefined ? undefined : blobAt(git, checkout, tip, path);
  } catch (error) {
    if (error instanceof StoreError) {
      throw error;
    }
    throw invalidWorkFile(project, id, errorText(error));
  }
  return text === undefined ? null : parseWorkFile(project, id, text);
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
 * The text of each work file on the project's default branch, by file name without `.md`, from one
 * Git call. Subdirectories hold index pages, not work files.
 */
export function committedWorkFiles(git: GitRunner, project: Project): Map<string, string> {
  const directory = workDirectory(project);
  try {
    const files = readFilesAt(git, projectCheckout(project), defaultBranchRef(project), directory);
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
  } catch (error) {
    throw error instanceof StoreError ? error : projectGitFailed(error);
  }
}

/**
 * The work files on the project's local default branch whose `supersedes` (one ID or a list) names
 * `id`, in ID order. One `git grep` for the ID narrows the candidates, which are then parsed. The
 * item's own file always matches, so a failing grep is a checkout error.
 */
export function mainSuccessors(git: GitRunner, project: Project, id: string): string[] {
  const checkout = projectCheckout(project);
  const branch = defaultBranchRef(project);
  const prefix = `${branch}:`;
  const directory = `${workDirectory(project)}/`;
  let listing: string;
  try {
    listing = git(checkout, ["grep", "-z", "-l", "-F", "-e", id, branch, "--", directory]);
  } catch (error) {
    throw projectGitFailed(error);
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
      const file = readMainWorkFile(git, project, stem);
      return file !== null && fieldIds(file.fields.supersedes).includes(id);
    })
    .sort();
}

/** The newest commit on the default branch that set the status of the work file `path` to `done`. */
export function doneCommit(git: GitRunner, project: Project, path: string): string {
  const checkout = projectCheckout(project);
  const branch = defaultBranchRef(project);
  let sha: string;
  try {
    sha = git(checkout, ["log", "-1", "--format=%H", "-G", "^status: *done", branch, "--", path]);
  } catch (error) {
    throw projectGitFailed(error);
  }
  sha = sha.trim();
  if (sha === "") {
    throw new ReasonedStoreError(
      "work-merge-unobserved",
      "commit status: done in the work file on the default branch",
    );
  }
  return sha;
}

/** Refuse, for `reason`, a released commit that the remote-tracking branch, when there is a remote, lacks. */
export function requirePushed(
  git: GitRunner,
  project: Project,
  sha: string,
  reason = "push the default branch, then retry",
): void {
  const checkout = projectCheckout(project);
  const remote = project.remote ?? (project.remotes.length === 0 ? null : projectRemote(project));
  if (remote !== null) {
    try {
      git(checkout, [
        "merge-base",
        "--is-ancestor",
        sha,
        `refs/remotes/${remote}/${project.branch}`,
      ]);
    } catch (error) {
      if (error instanceof StoreError) {
        throw error;
      }
      if (error instanceof GitError && error.status === 1) {
        throw new ReasonedStoreError("work-not-pushed", reason);
      }
      throw projectGitFailed(error);
    }
  }
}

/** An index without a valid `covers` hides which work IDs are taken, so it never reads as empty. */
export function indexInvalid(where: string): ReasonedStoreError {
  return new ReasonedStoreError(
    "summary-index-invalid",
    `covers in docs/summaries/README.md ${where} is invalid: correct it or restore it from Git`,
  );
}

/**
 * The work IDs the summaries on the project's default branch cover; null if their index is invalid.
 */
export function committedCovers(git: GitRunner, project: Project): Set<string> | null {
  const checkout = projectCheckout(project);
  const path = posix.join(project.within, SUMMARY_DIR, SUMMARY_INDEX);
  try {
    const tip = refTip(git, checkout, defaultBranchRef(project));
    const text = tip === undefined ? undefined : blobAt(git, checkout, tip, path);
    return text === undefined ? new Set() : text === null ? null : parseCovers(text);
  } catch (error) {
    throw projectGitFailed(error);
  }
}

/**
 * Whether the summaries on a project's default branch cover an item, read once per project.
 * `onError` receives a read failure or invalid index once per project; coverage then reads as empty
 * so the project's records stay listed.
 */
export function summarizedItems(
  git: GitRunner,
  onError: (project: Project, error: unknown) => void = () => {},
): (project: Project, id: string) => boolean {
  const read = (project: Project): ReadonlySet<string> => {
    let covered: Set<string> | null;
    try {
      covered = committedCovers(git, project);
    } catch (error) {
      onError(project, error);
      return new Set();
    }
    if (covered === null) {
      onError(project, indexInvalid(`on ${project.branch}`));
      return new Set();
    }
    return covered;
  };
  const covers = new Map<string, ReadonlySet<string>>();
  return (project, id) => {
    const covered = covers.get(project.id) ?? read(project);
    covers.set(project.id, covered);
    return covered.has(id);
  };
}
