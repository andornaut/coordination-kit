// The Git worktrees of a project's checkout: the caller's, whose work files and summaries a command
// reads or writes, and the one on an item's branch.
import { existsSync } from "node:fs";

import { type GitRunner, type Worktree, worktreeAt } from "../core/git.ts";
import type { Project } from "./projects.ts";

/** The command's caller: its Git runner and working directory. */
interface Caller {
  readonly cwd: string;
  readonly git: GitRunner;
}

/** The Git worktree holding the caller's working directory, or null outside any. */
export function callerWorktree({ cwd, git }: Caller): Worktree | null {
  try {
    return worktreeAt(git, cwd);
  } catch {
    return null;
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
  return git(checkout, ["worktree", "list", "--porcelain"])
    .split("\n\n")
    .map((entry) => entry.split("\n"))
    .find((lines) => lines.includes(`branch refs/heads/${branch}`))?.[0]
    ?.slice("worktree ".length);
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
  } catch {
    return { branch: null, worktree: null };
  }
  const path = listedWorktree(git, checkout, id);
  return {
    branch: id,
    worktree:
      path === undefined || !existsSync(path)
        ? null
        : { dirty: git(path, ["status", "--porcelain"]).trim() !== "", path },
  };
}
