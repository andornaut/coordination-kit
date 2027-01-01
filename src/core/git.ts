// Read-only Git access: repository resolution and the files under a directory on a ref. Every call
// reads local refs and objects only; nothing fetches, checks out or writes.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** The nearest folder at or above `path` that holds a `.git` entry, or null. It runs no Git. */
export function repositoryTop(path: string): string | null {
  for (let folder = resolve(path); ; folder = dirname(folder)) {
    if (lstatSync(join(folder, ".git"), { throwIfNoEntry: false }) !== undefined) {
      return folder;
    }
    if (folder === dirname(folder)) {
      return null;
    }
  }
}

/** Runs one read-only git command in `cwd` and returns stdout; throws on a nonzero exit. */
export type GitRunner = (cwd: string, args: readonly string[]) => string;

export class GitError extends Error {
  /** Git's exit status; null when Git did not run or exit. */
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "GitError";
    this.status = status;
  }
}

/**
 * Environment for a read-only git child: no caller GIT_* redirection, no prompt, no optional locks.
 */
function gitEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith("GIT_")) {
      result[key] = value;
    }
  }
  return { ...result, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
}

/** The git runner over the real binary. */
export function systemGit(
  env: NodeJS.ProcessEnv,
  options?: { readonly localOnly: boolean },
): GitRunner {
  const environment = gitEnvironment(env);
  if (options?.localOnly === true) {
    environment.GIT_ALLOW_PROTOCOL = "";
    environment.GIT_NO_LAZY_FETCH = "1";
  }
  return (cwd, args) => {
    const result = spawnSync(
      "git",
      ["-c", "core.quotePath=false", "-c", "log.showSignature=false", ...args],
      { cwd, encoding: "utf8", env: environment, maxBuffer: 1024 * 1024 * 1024 },
    );
    if (result.error !== undefined) {
      // A spawn reports a missing working directory as ENOENT, as it does a missing program.
      if (!existsSync(cwd)) {
        throw new GitError(`git-directory-missing: ${cwd}`);
      }
      throw new GitError(`git-unavailable: ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new GitError(`git-failed: ${result.stderr.trim().split("\n")[0] ?? ""}`, result.status);
    }
    return result.stdout;
  };
}

/** Whether `error` is Git finding no repository at a directory: a lasting state, not a failure. */
export function outsideRepository(error: unknown): boolean {
  return (
    error instanceof GitError && error.message.startsWith("git-failed: fatal: not a git repository")
  );
}

/**
 * Whether Git ignores `path` in the checkout at `root`. `check-ignore` exits 1 for a path it does
 * not ignore, including a tracked one; any other Git failure propagates.
 */
export function isIgnored(git: GitRunner, root: string, path: string): boolean {
  try {
    git(root, ["check-ignore", "--quiet", "--", path]);
    return true;
  } catch (error) {
    if (error instanceof GitError && error.status === 1) {
      return false;
    }
    throw error;
  }
}

/** Keep object reads local even in a partial clone. */
export function localGit(env: NodeJS.ProcessEnv): GitRunner {
  return systemGit(env, { localOnly: true });
}

/** A Git worktree: its top directory and the main checkout of its repository. */
export interface Worktree {
  readonly checkout: string;
  readonly top: string;
}

function worktreePaths(git: GitRunner, worktree: string): Worktree {
  const [top = "", common = ""] = git(worktree, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-common-dir",
  ])
    .trim()
    .split("\n");
  if (common === "") {
    throw new GitError("git-common-dir-unavailable");
  }
  return { checkout: common.endsWith("/.git") ? dirname(common) : common, top };
}

/** The main checkout of the repository a worktree belongs to: the parent of its common Git dir. */
export function repositoryRoot(git: GitRunner, worktree: string): string {
  return worktreePaths(git, worktree).checkout;
}

/** The worktree that holds the directory `path`, as real paths. Outside one it throws. */
export function worktreeAt(git: GitRunner, path: string): Worktree {
  const { checkout, top } = worktreePaths(git, path);
  return { checkout: realpathSync(checkout), top: realpathSync(top) };
}

/**
 * The commit the full ref name `ref` points to in `checkout`; undefined for an absent or unborn
 * ref.
 */
export function refTip(git: GitRunner, checkout: string, ref: string): string | undefined {
  return git(checkout, ["for-each-ref", "--format=%(refname) %(objectname)", ref])
    .split("\n")
    .find((line) => line.startsWith(`${ref} `))
    ?.slice(ref.length + 1);
}

/**
 * The text of `path` in commit `tip`: undefined when absent, null when it is not a regular file.
 */
export function blobAt(
  git: GitRunner,
  checkout: string,
  tip: string,
  path: string,
): string | undefined | null {
  const entry = git(checkout, ["ls-tree", "--full-tree", tip, "--", path]);
  if (entry === "") {
    return undefined;
  }
  const object = /^100(?:644|755) blob ([0-9a-f]+)\t/u.exec(entry)?.[1];
  return object === undefined ? null : git(checkout, ["cat-file", "blob", object]);
}

/**
 * The text of every file below `paths` on each of `refs`, by `ref:path` with the repository-relative
 * path, from one `git grep` over the trees. Empty files and binary files are absent; so is everything
 * when the paths hold no text.
 */
export function grepFiles(
  git: GitRunner,
  repository: string,
  refs: readonly string[],
  paths: readonly string[],
): Map<string, string> {
  let output: string;
  try {
    output = git(repository, ["grep", "-z", "-I", "--no-color", "-e", "", ...refs, "--", ...paths]);
  } catch (error) {
    // Exit 1: nothing matched.
    if (error instanceof GitError && error.status === 1) {
      return new Map();
    }
    throw error;
  }
  const lines = new Map<string, string[]>();
  for (const line of output.split("\n")) {
    const end = line.indexOf("\0");
    if (end < 0) {
      continue;
    }
    const path = line.slice(0, end);
    const text = lines.get(path) ?? [];
    text.push(line.slice(end + 1));
    lines.set(path, text);
  }
  return new Map([...lines].map(([path, text]) => [path, `${text.join("\n")}\n`]));
}

/** The regular files among `paths` on each of `refs`, as `ref:path`, also those that `grepFiles` leaves out. */
export function existingFiles(
  git: GitRunner,
  repository: string,
  refs: readonly string[],
  paths: readonly string[],
): Set<string> {
  try {
    // No line matches the inverted empty pattern, so every file is one without a match.
    const args = ["grep", "-z", "-L", "-v", "-e", "", ...refs, "--", ...paths];
    return new Set(git(repository, args).split("\0"));
  } catch (error) {
    if (error instanceof GitError && error.status === 1) {
      return new Set();
    }
    throw error;
  }
}

/** The files that `grepFiles` finds under `directory` on `ref`, by path. */
export function readFilesAt(
  git: GitRunner,
  repository: string,
  ref: string,
  directory: string,
): Map<string, string> {
  return new Map(
    [...grepFiles(git, repository, [ref], [`${directory}/`])].map(([name, text]) => [
      name.slice(ref.length + 1),
      text,
    ]),
  );
}
