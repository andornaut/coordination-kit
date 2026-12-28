// The root a command runs against. A folder in a linked worktree is never a root of its own: the
// same folder of its repository's primary checkout is, so that one repository has one store.
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { isRecorded } from "../configuration/findWorkspace.ts";
import { CONFIG_FILE_NAME, STATE_DIR_NAME } from "../configuration/layout.ts";
import { foreignPart, foreignPath } from "../configuration/owner.ts";
import {
  linkedWorkspace,
  linkFile,
  repositoryTop,
  workspaceOf,
} from "../configuration/workspaceLink.ts";
import { realpathIfExists } from "../files/durable.ts";
import { systemGit } from "../git.ts";

/** The nearest folder at or above `path` that holds a `.git` entry, when that entry is a file. */
function linkedTop(path: string): string | null {
  for (let folder = resolve(path); ; folder = dirname(folder)) {
    const entry = lstatSync(join(folder, ".git"), { throwIfNoEntry: false });
    if (entry !== undefined) {
      return entry.isFile() ? folder : null;
    }
    if (folder === dirname(folder)) {
      return null;
    }
  }
}

/**
 * The root at the folder `path`: when `path` is in a linked worktree, the same folder of the
 * repository's primary checkout, else `path` itself. When Git cannot read the folder, one with
 * state stays its own root and any other is an error: a linked worktree whose primary checkout
 * moved would read as a second, empty store.
 */
export function rootAt(env: NodeJS.ProcessEnv, path: string): string {
  const top = linkedTop(path);
  if (top === null) {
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

/** A workspace, or the link to one, that another user could have put above the working directory. */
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

/** The workspace of the checkout `folder`, or null. That of another user is refused before it is read. */
function ownWorkspace(folder: string): string | null {
  const configured = present(join(folder, CONFIG_FILE_NAME));
  const root = configured ? folder : linkedWorkspace(folder);
  if (root !== null) {
    refuseForeign(foreignPart(root));
  }
  return configured ? folder : workspaceOf(folder);
}

/** The workspace at `folder` itself, or the one that its link names; null without either. */
function workspaceAt(folder: string): string | null {
  const configured = present(join(folder, CONFIG_FILE_NAME));
  if (!configured) {
    // Another user's state folder may be private, so its owner comes before what it holds.
    refuseForeign(foreignPath(join(folder, STATE_DIR_NAME)));
    if (!present(linkFile(folder))) {
      return null;
    }
  }
  refuseForeign(foreignPath(folder, STATE_DIR_NAME, relative(folder, linkFile(folder))));
  return ownWorkspace(folder);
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
 * the nearest folder at or above the working directory that is a workspace or has the link of a project's
 * checkout to one. One above the working directory counts only when the user has used it or it is the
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

/** The root whose installed copy runs `init` for `path`: `path`, or the workspace that its link names. */
export function initRoot(env: NodeJS.ProcessEnv, path: string): string {
  const folder = rootAt(env, path);
  const root = (realpathIfExists(folder) === null ? null : ownWorkspace(folder)) ?? folder;
  refuseForeign(foreignPart(root));
  return root;
}
