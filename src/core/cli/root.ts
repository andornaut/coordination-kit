// The root a command runs against. A folder in a linked worktree is never a root of its own: the
// same folder of its repository's primary checkout is, so that one repository has one store.
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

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
 * repository's primary checkout, else `path` itself. A folder whose Git cannot be read is returned
 * as given.
 */
export function rootAt(env: NodeJS.ProcessEnv, path: string): string {
  const top = linkedTop(path);
  if (top === null) {
    return path;
  }
  try {
    const [gitDir, common = ""] = systemGit(env)(top, [
      "rev-parse",
      "--path-format=absolute",
      "--git-dir",
      "--git-common-dir",
    ])
      .trim()
      .split("\n");
    // A submodule has one Git directory; a bare repository has no primary checkout.
    return gitDir !== common && common.endsWith("/.git")
      ? join(realpathSync(dirname(common)), relative(realpathSync(top), realpathSync(path)))
      : path;
  } catch {
    return path;
  }
}
