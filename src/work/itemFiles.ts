// The work file of an item, wherever it counts: on the default branch, or for an item that reaches it
// through a pull request on the item's own branch until the merge. Nothing is fetched.
import { existingFiles, GitError, type GitRunner, grepFiles, refTip } from "../core/git.ts";
import { WORK_ID } from "../core/ids.ts";
import type { ReasonedStoreError } from "../store/types.ts";
import { parseFrontMatter } from "../workfiles/files.ts";
import {
  committedCovers,
  type CommittedWorkFile,
  committedWorkFiles,
  invalidWorkFile,
  isOpen,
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
 * without one, empty for an empty or binary one, and null when Git cannot read the branch. One Git call
 * reads them all, and one more looks for those without text. A branch that Git cannot read fails the
 * call, and the halves are then read apart to find it.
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
    const checkout = projectCheckout(project);
    const nameOf = (ref: string) => `${ref}:${pathOf(ref)}`;
    const paths = (of: readonly string[]) => [...new Set(of.map(pathOf))];
    const files = grepFiles(git, checkout, refs, paths(refs));
    const without = refs.filter((ref) => !files.has(nameOf(ref)));
    const left =
      without.length === 0 ? null : existingFiles(git, checkout, without, paths(without));
    return new Map(
      refs.flatMap((ref) => {
        const text = files.get(nameOf(ref)) ?? (left?.has(nameOf(ref)) === true ? "" : undefined);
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

/** Whether Git confirms `args`; not when it cannot tell. */
function holds(git: GitRunner, checkout: string, args: readonly string[]): boolean {
  try {
    git(checkout, args);
    return true;
  } catch (error) {
    if (error instanceof GitError) {
      return false;
    }
    throw error;
  }
}

/** Whether the commit of the ref `ref` contains that of `other`; not when Git cannot tell. */
export const contains = (git: GitRunner, checkout: string, ref: string, other: string): boolean =>
  holds(git, checkout, ["merge-base", "--is-ancestor", other, ref]);

/** Work files on the branches of their items, by ID, and the items whose branch Git cannot read. */
interface BranchFiles {
  readonly files: ReadonlyMap<string, string>;
  readonly unreadable: readonly string[];
}

/** Whether the work file `text` belongs to an item that needs a pull request. */
const asksPr = (project: Project, text: string | null | undefined): boolean =>
  text != null && (project.requiresPr || parseFrontMatter(text)?.fields.pr !== undefined);

/** Whether the work file `text` on the default branch counts, whatever the item's branch has. */
function settled(project: Project, text: string): boolean {
  const status = parseFrontMatter(text)?.fields.status;
  return !(asksPr(project, text) && typeof status === "string" && isOpen(status));
}

/**
 * The text of the work file on the branch of each item that asks for a pull request, or of the item
 * `only`, where that file counts. `onMain` gives the file on the default branch: it counts when it is
 * closed or asks for no pull request, or when the branch did not change it. A branch without commits of
 * its own, and an item that the summaries cover, are left from finished work.
 *
 * The local branch counts, or the one of the checkout's only remote when there is no other or it
 * contains the local one.
 */
export function branchWorkFiles(
  git: GitRunner,
  project: Project,
  onMain: (id: string) => string | undefined,
  only?: string,
): BranchFiles {
  const checkout = projectCheckout(project);
  const local = "refs/heads";
  const remote = project.remote === null ? null : `refs/remotes/${project.remote}`;
  const folders = remote === null ? [local] : [local, remote];
  const patterns = folders.map((folder) => (only === undefined ? folder : `${folder}/${only}`));
  const decided = (id: string) => {
    const main = onMain(id);
    return main !== undefined && settled(project, main);
  };
  const list = (...filter: string[]) =>
    git(checkout, ["for-each-ref", ...filter, "--format=%(refname)", ...patterns])
      .split("\n")
      .filter((ref) => {
        const id = idOf(ref);
        return WORK_ID.test(id) && folders.includes(ref.slice(0, -id.length - 1)) && !decided(id);
      });
  try {
    const all = list();
    // Git leaves a branch whose commit it cannot read out of a list with a filter.
    const merged = new Set(all.length === 0 ? [] : list(`--merged=${defaultBranchRef(project)}`));
    const refs = all.filter((ref) => !merged.has(ref));
    const texts = readBranches(git, project, refs);
    // An empty file says nothing of what the item needs, and counts as one that is not valid.
    const asks = (text: string | null | undefined) => text === "" || asksPr(project, text);
    const changed = (id: string, ref: string) =>
      !holds(git, checkout, [
        ...["diff", "--quiet", `${defaultBranchRef(project)}...${ref}`],
        ...["--", `:(top,literal)${workFilePath(project, id)}`],
      ]);
    const files = new Map<string, string>();
    const unreadable: string[] = [];
    for (const id of new Set(refs.map(idOf))) {
      const [here, there] = [`${local}/${id}`, `${remote}/${id}`];
      const [own, theirs] = [texts.get(here), texts.get(there)];
      const differ = own !== theirs && refs.includes(here) && refs.includes(there);
      const ahead = differ && (asks(own) || asks(theirs)) && contains(git, checkout, there, here);
      const ref = ahead || own == null ? there : here;
      const text = texts.get(ref);
      const main = onMain(id);
      if (asks(text)) {
        if (main === undefined || (main !== text && changed(id, ref))) {
          files.set(id, text!);
        }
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
 * The work file of item `id` as committed: on the default branch, or until the merge on the item's
 * branch when the item asks for a pull request. Null without one; the refusals are those of `readMainWorkFile`.
 */
export function readWorkFile(
  git: GitRunner,
  project: Project,
  id: string,
): CommittedWorkFile | null {
  const main = readMainWorkFile(git, project, id);
  if (
    project.checkout === null ||
    (main === null ? unborn(git, project) : settled(project, main.text))
  ) {
    return main;
  }
  const { files, unreadable } = branchWorkFiles(git, project, () => main?.text, id);
  if (unreadable.length > 0) {
    throw unreadableBranch(project, id);
  }
  const text = files.get(id);
  return text === undefined ? main : parseWorkFile(project, id, text, id, main !== null);
}

const prefixOf = (id: string) => id.slice(0, id.lastIndexOf("-"));

/**
 * The text of each work file of the project that `readWorkFile` finds, its branch, and the text on the
 * default branch if it is there, by ID. `unreadable`
 * has the items whose branch Git cannot read and whose prefix is one of the project's, or any when it has
 * no other item, because projects can share a checkout.
 */
export function itemWorkFiles(
  git: GitRunner,
  project: Project,
): {
  readonly files: ReadonlyMap<
    string,
    { readonly branch: string; readonly main?: string | undefined; readonly text: string }
  >;
  readonly unreadable: readonly string[];
} {
  const main = committedWorkFiles(git, project);
  const own = branchWorkFiles(git, project, (id) => main.get(id));
  const files = new Map([
    ...[...main].map(([id, text]) => [id, { branch: project.branch, main: text, text }] as const),
    ...[...own.files].map(([id, text]) => [id, { branch: id, main: main.get(id), text }] as const),
  ]);
  const prefixes = new Set([...files.keys()].map(prefixOf));
  return {
    files,
    unreadable: own.unreadable.filter((id) => prefixes.size === 0 || prefixes.has(prefixOf(id))),
  };
}
