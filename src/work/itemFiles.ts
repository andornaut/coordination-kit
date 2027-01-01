// The work file of an item, wherever it counts: on the default branch, or for an item that reaches it
// through a pull request on the item's own branch until the merge. Nothing is fetched.
import { GitError, type GitRunner, grepFiles, refTip } from "../core/git.ts";
import { WORK_ID } from "../core/ids.ts";
import { parseFrontMatter } from "../workfiles/files.ts";
import {
  committedCovers,
  type CommittedWorkFile,
  committedWorkFiles,
  parseWorkFile,
  readMainWorkFile,
} from "./committed.ts";
import {
  defaultBranchRef,
  type Project,
  projectCheckout,
  projectGitFailed,
  workFilePath,
} from "./projects.ts";

const idOf = (ref: string) => ref.slice(ref.lastIndexOf("/") + 1);

/**
 * The text of the work file that each of `refs`, item branches, has for its own item, by ref. One Git
 * call reads them all. A branch that Git cannot read fails the call, and is then left out by halves.
 */
function readBranches(
  git: GitRunner,
  project: Project,
  refs: readonly string[],
): Map<string, string> {
  if (refs.length === 0) {
    return new Map();
  }
  const pathOf = (ref: string) => workFilePath(project, idOf(ref));
  try {
    const files = grepFiles(git, projectCheckout(project), refs, [...new Set(refs.map(pathOf))]);
    return new Map(
      refs.flatMap((ref) => {
        const text = files.get(`${ref}:${pathOf(ref)}`);
        return text === undefined ? [] : [[ref, text]];
      }),
    );
  } catch (error) {
    if (!(error instanceof GitError)) {
      throw error;
    }
    const half = Math.ceil(refs.length / 2);
    return refs.length === 1
      ? new Map()
      : new Map([
          ...readBranches(git, project, refs.slice(0, half)),
          ...readBranches(git, project, refs.slice(half)),
        ]);
  }
}

/** Whether the commit of the ref `ref` contains that of `other`; not when Git cannot tell. */
function contains(git: GitRunner, checkout: string, ref: string, other: string): boolean {
  try {
    git(checkout, ["merge-base", "--is-ancestor", other, ref]);
    return true;
  } catch (error) {
    if (error instanceof GitError) {
      return false;
    }
    throw error;
  }
}

/**
 * The text of the work file of each item that is only on its own branch and asks for a pull request, by
 * ID, or of the item `only`. `onMain` tells the items whose file on the default branch counts. A branch
 * without commits of its own, and an item that the summaries cover, are left from finished work.
 *
 * The local branch counts, or the one of the checkout's only remote when there is no other or it
 * contains the local one.
 */
export function branchWorkFiles(
  git: GitRunner,
  project: Project,
  onMain: (id: string) => boolean,
  only?: string,
): Map<string, string> {
  const checkout = projectCheckout(project);
  const main = defaultBranchRef(project);
  const local = "refs/heads";
  const remote = project.remote === null ? null : `refs/remotes/${project.remote}`;
  const folders = remote === null ? [local] : [local, remote];
  const patterns = folders.map((folder) => (only === undefined ? folder : `${folder}/${only}`));
  try {
    const refs = git(checkout, [
      "for-each-ref",
      `--no-merged=${main}`,
      "--format=%(refname)",
      ...patterns,
    ])
      .split("\n")
      .filter((ref) => {
        const id = idOf(ref);
        return WORK_ID.test(id) && folders.includes(ref.slice(0, -id.length - 1)) && !onMain(id);
      });
    const texts = readBranches(git, project, refs);
    const asks = (text: string | undefined) =>
      text !== undefined && (project.requiresPr || parseFrontMatter(text)?.fields.pr !== undefined);
    const found = new Map<string, string>();
    for (const id of new Set(refs.map(idOf))) {
      const [here, there] = [`${local}/${id}`, `${remote}/${id}`];
      const [own, theirs] = [texts.get(here), texts.get(there)];
      const differ = own !== theirs && refs.includes(here) && refs.includes(there);
      const text =
        differ && (asks(own) || asks(theirs))
          ? contains(git, checkout, there, here)
            ? theirs
            : own
          : (own ?? theirs);
      if (asks(text)) {
        found.set(id, text!);
      }
    }
    const covered = found.size === 0 ? null : committedCovers(git, project);
    return new Map([...found].filter(([id]) => covered?.has(id) !== true));
  } catch (error) {
    throw error instanceof GitError ? projectGitFailed(error) : error;
  }
}

/** Whether the default branch has no commit, so that no branch can be compared with it. */
function unborn(git: GitRunner, project: Project): boolean {
  try {
    return refTip(git, projectCheckout(project), defaultBranchRef(project)) === undefined;
  } catch (error) {
    throw projectGitFailed(error);
  }
}

/**
 * The work file of item `id` as committed: on the default branch, else on the item's branch when the
 * item asks for a pull request. Null without one; the refusals are those of `readMainWorkFile`.
 */
export function readWorkFile(
  git: GitRunner,
  project: Project,
  id: string,
): CommittedWorkFile | null {
  const main = readMainWorkFile(git, project, id);
  if (main !== null || project.checkout === null || unborn(git, project)) {
    return main;
  }
  const text = branchWorkFiles(git, project, () => false, id).get(id);
  return text === undefined ? null : parseWorkFile(project, id, text, id);
}

/** The text of each work file of the project that `readWorkFile` finds, and its branch, by ID. */
export function itemWorkFiles(
  git: GitRunner,
  project: Project,
): Map<string, { readonly branch: string; readonly text: string }> {
  const main = committedWorkFiles(git, project);
  const own = branchWorkFiles(git, project, (id) => main.has(id));
  return new Map([
    ...[...main].map(([id, text]) => [id, { branch: project.branch, text }] as const),
    ...[...own].map(([id, text]) => [id, { branch: id, text }] as const),
  ]);
}
