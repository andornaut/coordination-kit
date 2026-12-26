// The root a command runs against. A folder in a linked worktree is never a root of its own: the
// same folder of its repository's primary checkout is, so that one repository has one store.
import { existsSync, lstatSync, realpathSync, type Stats } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { STATE_DIR_NAME } from "../configuration/layout.ts";
import { workspaceOf } from "../configuration/workspaceLink.ts";
import { systemGit } from "../git.ts";

/** The entry at `path`, or null only when absence is confirmed without a dangling parent. */
function lstatIfExists(path: string): Stats | null {
  const at = resolve(path);
  try {
    return lstatSync(at);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    const parent = dirname(at);
    if (parent === at || lstatIfExists(parent) === null) {
      return null;
    }
    // A parent entry exists. Resolving it distinguishes a missing final entry from a dangling
    // parent symlink, which also reports ENOENT for the full path.
    realpathSync(parent);
    return null;
  }
}

/** The real path at `path`, or null only for a confirmed absence. */
function realpathIfExists(path: string): string | null {
  return lstatIfExists(path) === null ? null : realpathSync(path);
}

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

/**
 * The root of a command: `--root`, then a nonempty COORDINATION_KIT_ROOT, then the working
 * directory, or the workspace that its link names. Only the folder itself counts, never one above
 * it: neither a coordination-kit.json nor a link is looked up from a folder below it.
 */
export function commandRoot(
  { cwd, env }: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
  root: string | undefined,
): string {
  const given = root ?? (env.COORDINATION_KIT_ROOT || undefined);
  if (given !== undefined) {
    return rootAt(env, resolve(cwd, given));
  }
  const folder = rootAt(env, cwd);
  return (realpathIfExists(folder) === null ? null : workspaceOf(folder)) ?? folder;
}
