// A worktree port double: one Git repository with its worktrees, local branches and other paths.
import type { ProcessResult, WorktreePort } from "../types.ts";

export interface RepositoryState {
  /** Registered worktree paths and the branch each has checked out. */
  worktrees?: Record<string, string | null>;
  branches?: string[];
  /** Paths that exist without being worktrees. */
  paths?: string[];
  /** Fail every Git command whose arguments start with these, with this stderr. */
  failures?: { args: string[]; stderr: string }[];
}

export type RepositoryPort = WorktreePort & {
  calls: string[][];
  state: Required<RepositoryState>;
};

/** Serve `worktree list --porcelain -z`, `show-ref` and `worktree add` from a mutable state. */
export function gitRepository(initial: RepositoryState = {}): RepositoryPort {
  const state: Required<RepositoryState> = {
    worktrees: {},
    branches: [],
    paths: [],
    failures: [],
    ...structuredClone(initial),
  };
  const calls: string[][] = [];
  const ok = (stdout = ""): ProcessResult => ({ status: 0, stdout, stderr: "" });
  const git = (args: string[]): ProcessResult => {
    calls.push(args);
    const [, , ...command] = args;
    const failure = state.failures.find((entry) =>
      entry.args.every((arg, index) => command[index] === arg),
    );
    if (failure) {
      return { status: 128, stdout: "", stderr: `${failure.stderr}\n` };
    }
    const joined = command.join(" ");
    if (joined === "worktree list --porcelain -z") {
      return ok(
        Object.entries(state.worktrees)
          .map(
            ([path, branch]) =>
              `worktree ${path}\0HEAD ${"0".repeat(40)}\0${branch ? `branch ${branch}` : "detached"}\0\0`,
          )
          .join(""),
      );
    }
    if (command[0] === "show-ref") {
      const branch = String(command.at(-1)).replace("refs/heads/", "");
      return { status: state.branches.includes(branch) ? 0 : 1, stdout: "", stderr: "" };
    }
    if (command[0] === "worktree" && command[1] === "add") {
      const create = command[2] === "-b";
      const [path, branch] = create
        ? [String(command[4]), String(command[3])]
        : [String(command[2]), String(command[3])];
      if (create === state.branches.includes(branch)) {
        return { status: 128, stdout: "", stderr: `fatal: branch ${branch}\n` };
      }
      if (create) {
        state.branches.push(branch);
      }
      state.worktrees[path] = `refs/heads/${branch}`;
      return ok();
    }
    return { status: 129, stdout: "", stderr: `unexpected git ${joined}\n` };
  };
  return {
    calls,
    state,
    exists: (path) => Object.hasOwn(state.worktrees, path) || state.paths.includes(path),
    git,
  };
}
