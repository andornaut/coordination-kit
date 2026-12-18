// Role worktrees. Coordination Kit derives each role's worktree, `<app dir>/.worktrees/<role>`
// (`default` for a single-role app), and never creates it. `start` creates a missing one just
// before it launches the role; `check` and `status` only report it.
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

import { processFailure } from "./coordination-cli.ts";
import type { RoleEntry, RoleList, WorktreePort } from "./types.ts";

export const systemWorktrees: WorktreePort = {
  exists: existsSync,
  git: (args) =>
    spawnSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60000,
    }),
};

/**
 * A worktree `start` created: its path, its branch, and `from`, the app's default branch, when it
 * also created the branch.
 */
export interface WorktreeCreation {
  action: "created";
  path: string;
  branch: string;
  from?: string;
}

/** The branch of a role's worktree: the role's name, or `default` for a single-role app. */
export function worktreeBranch(entry: RoleEntry): string {
  return entry.role ?? "default";
}

interface ListedWorktree {
  path: string;
  branch: string | null;
}

/** Parse `git worktree list --porcelain -z`: NUL-terminated attribute lines, one record each. */
export function parseWorktreeList(output: string): ListedWorktree[] {
  const worktrees: ListedWorktree[] = [];
  for (const line of output.split("\0")) {
    if (line.startsWith("worktree ")) {
      worktrees.push({ path: line.slice("worktree ".length), branch: null });
    } else if (line.startsWith("branch ") && worktrees.length) {
      worktrees[worktrees.length - 1]!.branch = line.slice("branch ".length);
    }
  }
  return worktrees;
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Make sure a role's derived worktree exists before its launch. An existing path must be a
 * registered worktree of the app's repository, and is left as it is. A missing one is created
 * with Git in the app's primary checkout: on the local branch named after the role when there is
 * one, else on a new branch of that name from the app's default branch in `role list`. Never
 * moves, resets or modifies an existing worktree or branch. Returns the creation, or null when the
 * worktree already existed. Throws when the path is not a worktree of the repository, the branch
 * is checked out elsewhere, or Git fails; the caller reports the role as blocked.
 */
export function ensureWorktree(
  port: WorktreePort,
  roleList: RoleList,
  entry: RoleEntry,
): WorktreeCreation | null {
  const listing = roleList.apps[entry.app];
  const app = listing?.path;
  if (!listing || !app) {
    throw new Error(`app ${entry.app} has no checkout path`);
  }
  const base = listing.branch;
  const path = entry.worktree;
  const git = (args: string[]) => port.git(["-C", app, ...args]);
  const listed = git(["worktree", "list", "--porcelain", "-z"]);
  if (listed.error || listed.status !== 0) {
    throw new Error(`git worktree list failed in ${app}: ${processFailure(listed)}`);
  }
  const worktrees = parseWorktreeList(listed.stdout ?? "");
  if (port.exists(path)) {
    if (worktrees.some((worktree) => canonical(worktree.path) === canonical(path))) {
      return null;
    }
    throw new Error(`${path} exists but is not a worktree of ${app}`);
  }
  const branch = worktreeBranch(entry);
  const holder = worktrees.find((worktree) => worktree.branch === `refs/heads/${branch}`);
  if (holder) {
    throw new Error(`branch ${branch} is checked out at ${holder.path}`);
  }
  const ref = git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (ref.error || (ref.status !== 0 && ref.status !== 1)) {
    throw new Error(`git show-ref failed in ${app}: ${processFailure(ref)}`);
  }
  const existing = ref.status === 0;
  const added = git(
    existing ? ["worktree", "add", path, branch] : ["worktree", "add", "-b", branch, path, base],
  );
  if (added.error || added.status !== 0) {
    throw new Error(`git worktree add failed in ${app}: ${processFailure(added)}`);
  }
  return { action: "created", path, branch, ...(existing ? {} : { from: base }) };
}
