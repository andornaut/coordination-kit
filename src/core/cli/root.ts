// The root a command runs against. A folder in a linked worktree is never a root of its own: the
// same folder of its repository's primary checkout is, so that one repository has one store.
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { CheckoutAmbiguous, isRecorded, workspacesOf } from "../configuration/findWorkspace.ts";
import { CONFIG_FILE_NAME, STATE_DIR_NAME } from "../configuration/layout.ts";
import { foreignPart } from "../configuration/owner.ts";
import { realpathIfExists } from "../files/durable.ts";
import { repositoryTop, systemGit } from "../git.ts";

/**
 * The root at the folder `path`: when `path` is in a linked worktree, the same folder of the
 * repository's primary checkout, else `path` itself. When Git cannot read the folder, one with
 * state stays its own root and any other is an error: a linked worktree whose primary checkout
 * moved would read as a second, empty store.
 */
export function rootAt(env: NodeJS.ProcessEnv, path: string): string {
  const top = repositoryTop(path);
  if (top === null || !lstatSync(join(top, ".git")).isFile()) {
    return path;
  }
  let output;
  try {
    output = systemGit(env)(top, [
      "rev-parse",
      "--path-format=absolute",
      "--git-dir",
      "--git-common-dir",
    ]);
  } catch (error) {
    if (existsSync(join(path, STATE_DIR_NAME))) {
      return path;
    }
    throw error;
  }
  const [gitDir, common = ""] = output.trim().split("\n");
  // A submodule has one Git directory; a bare repository has no primary checkout.
  return gitDir !== common && common.endsWith("/.git")
    ? join(realpathSync(dirname(common)), relative(realpathSync(top), realpathSync(path)))
    : path;
}

/** A workspace that another user could have put above the working directory. */
export class WorkspaceForeign extends Error {
  constructor(path: string) {
    super(`${path} belongs to another user; name the workspace with --workspace to use it`);
    this.name = "WorkspaceForeign";
  }
}

/** Refuse a `path` that another user owns; null is none. */
function refuseForeign(path: string | null): void {
  if (path !== null) {
    throw new WorkspaceForeign(path);
  }
}

const present = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** The workspace at `folder` itself, or the one that has the Git checkout there; null without either. */
function workspaceAt(folder: string): string | null {
  if (present(join(folder, CONFIG_FILE_NAME))) {
    refuseForeign(foreignPart(folder));
    return folder;
  }
  const roots = present(join(folder, ".git")) ? workspacesOf(folder) : [];
  if (roots.length > 1) {
    throw new CheckoutAmbiguous(folder, roots);
  }
  return roots[0] ?? null;
}

/** Where a command runs. */
export interface Place {
  /** The working directory, or the same folder of the primary checkout for one in a linked worktree. */
  readonly folder: string;
  /** The current workspace, or null outside one. */
  readonly root: string | null;
  /** The workspace above `folder` that does not count, because nothing says that the user trusts it. */
  readonly untrusted?: string;
  /** The refusal of the workspace above `folder`, when it is another user's. Nothing in it is read. */
  readonly foreign?: WorkspaceForeign;
}

/**
 * The current workspace: `given` by `--workspace`, then a nonempty COORDINATION_KIT_WORKSPACE, then
 * the nearest folder at or above the working directory that is a workspace or the checkout of a project
 * of a recorded one. One above the working directory counts only when the user has used it or it is the
 * top of the Git checkout that holds the working directory, so that a shared parent such as /tmp
 * supplies no code.
 */
export function currentWorkspace(
  { cwd, env }: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
  given: string | undefined,
): Place {
  const named = given ?? (env.COORDINATION_KIT_WORKSPACE || undefined);
  if (named !== undefined) {
    const root = rootAt(env, resolve(cwd, named));
    return { folder: root, root };
  }
  const folder = rootAt(env, cwd);
  const start = realpathIfExists(folder) ?? folder;
  for (let at = start; ; at = dirname(at)) {
    let root: string | null;
    try {
      root = workspaceAt(at);
    } catch (error) {
      if (error instanceof WorkspaceForeign && at !== start) {
        return { folder, foreign: error, root: null };
      }
      throw error;
    }
    if (root !== null) {
      return at === start || at === repositoryTop(start) || isRecorded(realpathSync(root))
        ? { folder, root }
        : { folder, root: null, untrusted: root };
    }
    if (at === dirname(at)) {
      return { folder, root: null };
    }
  }
}

/** The root whose installed copy runs `init` for `path`. */
export function initRoot(env: NodeJS.ProcessEnv, path: string): string {
  const root = rootAt(env, path);
  refuseForeign(foreignPart(root));
  return root;
}
