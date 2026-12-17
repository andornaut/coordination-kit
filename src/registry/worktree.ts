// Role worktrees are derived from the configuration, never stored. Every role works in a linked
// worktree of its app's repository at `<app dir>/.worktrees/<role name>`, where a single-role app's
// one role is named `default`. Coordination Kit never creates one: setup runs `git worktree add`.
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

import { splitRoleKey } from "../core/address.ts";
import { SINGLE_ROLE_NAME, type WorkspaceConfig } from "../core/configuration/config.ts";
import { type GitRunner, outsideRepository } from "../core/git.ts";

/** The directory under an app's directory that holds its role worktrees. */
export const ROLE_WORKTREES = ".worktrees";

export interface RoleDirectories {
  /** The role's linked worktree: `<app dir>/.worktrees/<role name>`. */
  readonly worktree: string;
  /** The app's directory inside that worktree, where the role works. */
  readonly cwd: string;
  /** The app's directory itself. */
  readonly app: string;
}

/** The worktree name of a role key: `APP/ROLE` is `ROLE`, a single-role app's `APP` is `default`. */
export function worktreeName(role: string): string {
  return splitRoleKey(role).role ?? SINGLE_ROLE_NAME;
}

/**
 * The app directory relative to the root of the checkout holding it: empty at that root, and for a
 * missing directory or one outside any repository. Any other Git failure propagates.
 */
function withinCheckout(git: GitRunner, directory: string): string {
  if (!existsSync(directory)) {
    return "";
  }
  let top: string;
  try {
    top = git(directory, ["rev-parse", "--show-toplevel"]).trim();
  } catch (error) {
    if (outsideRepository(error)) {
      return "";
    }
    throw error;
  }
  const within = relative(realpathSync(top), realpathSync(directory));
  return within.startsWith("..") || isAbsolute(within) ? "" : within;
}

/**
 * A configured role's directories, absolute under `root`. An app below its checkout's root (a
 * monorepo) works in the same subdirectory of the role's worktree, which is a checkout of the whole
 * repository: an app at `ada` in the checkout at `.` has the worktree `ada/.worktrees/tech` and
 * works in `ada/.worktrees/tech/ada`.
 */
export function roleDirectories(
  git: GitRunner,
  root: string,
  config: Pick<WorkspaceConfig, "apps">,
  role: string,
): RoleDirectories {
  const app = resolve(root, config.apps[splitRoleKey(role).app]!.path);
  const worktree = join(app, ROLE_WORKTREES, worktreeName(role));
  const within = withinCheckout(git, app);
  return { app, cwd: within === "" ? worktree : join(worktree, within), worktree };
}

/**
 * Where `join` syncs a role's skills and a wake looks for its Codex conversation: the role's `cwd`
 * once its worktree exists, else the app's directory.
 */
export function roleWorkingDirectory(
  git: GitRunner,
  root: string,
  config: Pick<WorkspaceConfig, "apps">,
  role: string,
): string {
  const { app, cwd } = roleDirectories(git, root, config, role);
  return existsSync(cwd) ? cwd : app;
}
