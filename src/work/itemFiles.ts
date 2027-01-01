// The work file of an item, wherever it counts: on the default branch, or for an item that reaches it
// through a pull request on the item's own branch until the merge. Nothing is fetched.
import { GitError, type GitRunner, grepFiles, refTip } from "../core/git.ts";
import { WORK_ID } from "../core/ids.ts";
import type { ReasonedStoreError } from "../store/types.ts";
import { parseFrontMatter } from "../workfiles/files.ts";
import {
  committedCovers,
  type CommittedWorkFile,
  committedWorkFiles,
  invalidWorkFile,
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
 * The text of the work file that each of `refs`, item branches, has for its own item, by ref: absent
 * without one, and null when Git cannot read the branch. One Git call reads them all. A branch that it
 * cannot read fails that call, and the halves are then read apart to find it.
 */
function readBranches(
  git: GitRunner,
  project: Project,
  refs: readonly string[],
): Map<string, string | null> {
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
      ? new Map([[refs[0]!, null]])
      : new Map([
          ...readBranches(git, project, refs.slice(0, half)),
          ...readBranches(git, project, refs.slice(half)),
        ]);
  }
}

/** Whether the commit of the ref `ref` contains that of `other`; not when Git cannot tell. */
export function contains(git: GitRunner, checkout: string, ref: string, other: string): boolean {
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

/** Work files on the branches of their items, by ID, and the items whose branch Git cannot read. */
interface BranchFiles {
  readonly files: ReadonlyMap<string, string>;
  readonly unreadable: readonly string[];
}

/**
 * The text of the work file of each item that is only on its own branch and asks for a pull request, or
 * of the item `only`. `onMain` tells the items whose file on the default branch counts. A branch without
 * commits of its own, and an item that the summaries cover, are left from finished work.
 *
 * The local branch counts, or the one of the checkout's only remote when there is no other or it
 * contains the local one.
 */
export function branchWorkFiles(
  git: GitRunner,
  project: Project,
  onMain: (id: string) => boolean,
  only?: string,
): BranchFiles {
  const checkout = projectCheckout(project);
  const local = "refs/heads";
  const remote = project.remote === null ? null : `refs/remotes/${project.remote}`;
  const folders = remote === null ? [local] : [local, remote];
  const patterns = folders.map((folder) => (only === undefined ? folder : `${folder}/${only}`));
  const list = (...filter: string[]) =>
    git(checkout, ["for-each-ref", ...filter, "--format=%(refname)", ...patterns])
      .split("\n")
      .filter((ref) => {
        const id = idOf(ref);
        return WORK_ID.test(id) && folders.includes(ref.slice(0, -id.length - 1)) && !onMain(id);
      });
  try {
    const all = list();
    // Git leaves a branch whose commit it cannot read out of a list with a filter.
    const merged = new Set(all.length === 0 ? [] : list(`--merged=${defaultBranchRef(project)}`));
    const refs = all.filter((ref) => !merged.has(ref));
    const texts = readBranches(git, project, refs);
    const asks = (text: string | null | undefined) =>
      text != null && (project.requiresPr || parseFrontMatter(text)?.fields.pr !== undefined);
    const files = new Map<string, string>();
    const unreadable: string[] = [];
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
        files.set(id, text!);
      } else if (own === null || theirs === null) {
        unreadable.push(id);
      }
    }
    const covered = files.size + unreadable.length === 0 ? null : committedCovers(git, project);
    const open = (id: string) => covered?.has(id) !== true;
    return {
      files: new Map([...files].filter(([id]) => open(id))),
      unreadable: unreadable.filter(open),
    };
  } catch (error) {
    throw error instanceof GitError ? projectGitFailed(error) : error;
  }
}

/** The refusal of an item whose branch Git cannot read. */
export const unreadableBranch = (project: Project, id: string): ReasonedStoreError =>
  invalidWorkFile(project, id, "Git cannot read the branch", id);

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
  const { files, unreadable } = branchWorkFiles(git, project, () => false, id);
  if (unreadable.length > 0) {
    throw unreadableBranch(project, id);
  }
  const text = files.get(id);
  return text === undefined ? null : parseWorkFile(project, id, text, id);
}

const prefixOf = (id: string) => id.slice(0, id.lastIndexOf("-"));

/**
 * The text of each work file of the project that `readWorkFile` finds, and its branch, by ID. `unreadable`
 * has the items whose branch Git cannot read and whose prefix is one of the project's, or any when it has
 * no other item, because projects can share a checkout.
 */
export function itemWorkFiles(
  git: GitRunner,
  project: Project,
): {
  readonly files: ReadonlyMap<string, { readonly branch: string; readonly text: string }>;
  readonly unreadable: readonly string[];
} {
  const main = committedWorkFiles(git, project);
  const own = branchWorkFiles(git, project, (id) => main.has(id));
  const files = new Map([
    ...[...main].map(([id, text]) => [id, { branch: project.branch, text }] as const),
    ...[...own.files].map(([id, text]) => [id, { branch: id, text }] as const),
  ]);
  const prefixes = new Set([...files.keys()].map(prefixOf));
  return {
    files,
    unreadable: own.unreadable.filter((id) => prefixes.size === 0 || prefixes.has(prefixOf(id))),
  };
}
