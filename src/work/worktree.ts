// The Git worktrees of a project's checkout: the caller's, whose work files and summaries a command
// reads or writes, and the one on an item's branch.
import { statSync } from "node:fs";

import { shellWord } from "../core/cli/command.ts";
import {
  GitError,
  type GitRunner,
  outsideRepository,
  type Worktree,
  worktreeAt,
} from "../core/git.ts";
import { type Project, projectGitFailed } from "./projects.ts";

/** The command's caller: its Git runner and working directory. */
interface Caller {
  readonly cwd: string;
  readonly git: GitRunner;
}

/** The Git worktree holding the caller's working directory, or null outside any. */
export function callerWorktree({ cwd, git }: Caller): Worktree | null {
  try {
    if (statSync(cwd, { throwIfNoEntry: false }) === undefined) {
      return null;
    }
    return worktreeAt(git, cwd);
  } catch (error) {
    if (outsideRepository(error)) {
      return null;
    }
    throw projectGitFailed(error);
  }
}

/**
 * The top of the caller's worktree when it belongs to the project's checkout, else the checkout
 * itself.
 */
export function worktreeFor(caller: Worktree | null, checkout: string): string {
  return caller?.checkout === checkout ? caller.top : checkout;
}

/** The folder of the worktree Git lists for the local `branch` in `checkout`, present or not. */
export function listedWorktree(
  git: GitRunner,
  checkout: string,
  branch: string,
): string | undefined {
  try {
    return git(checkout, ["worktree", "list", "--porcelain"])
      .split("\n\n")
      .map((entry) => entry.split("\n"))
      .find((lines) => lines.includes(`branch refs/heads/${branch}`))?.[0]
      ?.slice("worktree ".length);
  } catch (error) {
    throw projectGitFailed(error);
  }
}

/**
 * The branch of item `id`, named after its ID in the project's checkout, and that branch's
 * worktree. A worktree Git still lists whose folder is gone counts as none.
 */
export function itemWorktree(
  git: GitRunner,
  { checkout }: Pick<Project, "checkout">,
  id: string,
): {
  readonly branch: string | null;
  readonly worktree: { readonly path: string; readonly dirty: boolean } | null;
} {
  if (checkout === null) {
    return { branch: null, worktree: null };
  }
  try {
    git(checkout, ["rev-parse", "--verify", "--quiet", `refs/heads/${id}`]);
  } catch (error) {
    if (error instanceof GitError && error.status === 1) {
      return { branch: null, worktree: null };
    }
    throw projectGitFailed(error);
  }
  const path = listedWorktree(git, checkout, id);
  if (path === undefined) {
    return { branch: id, worktree: null };
  }
  try {
    if (statSync(path, { throwIfNoEntry: false }) === undefined) {
      return { branch: id, worktree: null };
    }
    return {
      branch: id,
      worktree: { dirty: git(path, ["status", "--porcelain"]).trim() !== "", path },
    };
  } catch (error) {
    throw projectGitFailed(error);
  }
}

/**
 * The command that removes the worktree and branch of item `id`, or null without a branch or while
 * the primary checkout is on it. Git refuses it for uncommitted changes, and
 * with `-d` for an unmerged branch.
 */
export function removalCommand(
  git: GitRunner,
  project: Pick<Project, "checkout">,
  id: string,
  option: "-D" | "-d",
): string | null {
  const { branch, worktree } = itemWorktree(git, project, id);
  const checkout = project.checkout!;
  if (branch === null || worktree?.path === checkout) {
    return null;
  }
  const at = `git -C ${shellWord(checkout)}`;
  const listed = listedWorktree(git, checkout, id) !== undefined;
  return [
    ...(worktree === null ? [] : [`${at} worktree remove ${shellWord(worktree.path)}`]),
    // Git refuses to delete a branch while it lists a worktree of it whose folder is gone.
    ...(worktree === null && listed ? [`${at} worktree prune`] : []),
    `${at} branch ${option} ${branch}`,
  ].join(" && ");
}
