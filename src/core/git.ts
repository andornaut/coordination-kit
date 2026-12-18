// Read-only Git access: repository resolution and the files under a directory on a ref. Every call
// reads local refs and objects only; nothing fetches, checks out or writes.
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";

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

/** Environment for a read-only git child: no caller GIT_* redirection, no prompt, no optional locks. */
function gitEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith("GIT_")) {
      result[key] = value;
    }
  }
  return { ...result, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
}

/** The git runner over the real binary. `onCall` counts invocations for the performance bound. */
export function systemGit(
  env: NodeJS.ProcessEnv,
  onCall?: () => void,
  timeout?: number,
  options?: { readonly localOnly: boolean },
): GitRunner {
  const environment = gitEnvironment(env);
  if (options?.localOnly === true) {
    environment.GIT_ALLOW_PROTOCOL = "";
    environment.GIT_NO_LAZY_FETCH = "1";
  }
  return (cwd, args) => {
    onCall?.();
    const result = spawnSync(
      "git",
      ["-c", "core.quotePath=false", "-c", "log.showSignature=false", ...args],
      { cwd, encoding: "utf8", env: environment, maxBuffer: 1024 * 1024 * 1024, timeout },
    );
    if (result.error !== undefined) {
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
  return systemGit(env, undefined, undefined, { localOnly: true });
}

/** The main checkout of the repository a worktree belongs to: the parent of its common Git dir. */
export function repositoryRoot(git: GitRunner, worktree: string): string {
  const [, common = ""] = git(worktree, [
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
  return common.endsWith("/.git") ? dirname(common) : common;
}

/**
 * The text of every file under `directory` on `ref`, by repository-relative path, from one
 * `git grep` over the tree. Empty files and binary files are absent; so is everything when the
 * directory holds no text.
 */
export function readFilesAt(
  git: GitRunner,
  repository: string,
  ref: string,
  directory: string,
): Map<string, string> {
  let output: string;
  try {
    output = git(repository, [
      "grep",
      "-z",
      "-I",
      "--no-color",
      "-e",
      "",
      ref,
      "--",
      `${directory}/`,
    ]);
  } catch (error) {
    // Exit 1: nothing matched.
    if (error instanceof GitError && error.status === 1) {
      return new Map();
    }
    throw error;
  }
  const lines = new Map<string, string[]>();
  const prefix = `${ref}:`;
  for (const line of output.split("\n")) {
    const end = line.indexOf("\0");
    if (end < 0 || !line.startsWith(prefix)) {
      continue;
    }
    const path = line.slice(prefix.length, end);
    const text = lines.get(path) ?? [];
    text.push(line.slice(end + 1));
    lines.set(path, text);
  }
  return new Map([...lines].map(([path, text]) => [path, `${text.join("\n")}\n`]));
}
