// The configured projects as work sees them. A project is a directory inside some Git checkout, and
// several projects may share one checkout. Each project keeps its work files in `<project
// path>/docs/work/` on its checkout's default branch, and its store records under the project ID.
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { slugProblem } from "../core/address.ts";
import type { Layout } from "../core/configuration/layout.ts";
import {
  GitError,
  type GitRunner,
  outsideRepository,
  type Worktree,
  worktreeAt,
} from "../core/git.ts";
import { WORK_ID } from "../core/ids.ts";
import { MAX_ID } from "../core/limits.ts";
import type { Renames } from "../store/renames.ts";
import { projectUnknown, ReasonedStoreError, StoreError } from "../store/types.ts";
import { errorText, failureReason } from "./failure.ts";

/** The IDs a work file may carry, and a new question; a store record needs a work ID. */
export const ITEM_ID = new RegExp(`^[a-z0-9][a-z0-9-]{0,${MAX_ID - 1}}$`);

export interface Project {
  readonly id: string;
  readonly name: string;
  /** The absolute project directory, resolved through symbolic links when it exists. */
  readonly path: string;
  /** The main checkout holding the project, or null when it cannot be read. */
  readonly checkout: string | null;
  /** The checkout's default branch, or the fallback marked unavailable by `reason`. */
  readonly branch: string;
  /** Where `branch` came from. */
  readonly branchSource: BranchSource;
  /** The checkout's Git remotes, in Git's order; empty when none or made unknown by a failure. */
  readonly remotes: readonly string[];
  /** The checkout's only remote; null with none, several or a failure that leaves it unknown. */
  readonly remote: string | null;
  /** The project directory relative to its checkout: `""` at the checkout root, `/` separated. */
  readonly within: string;
  /** Whether its configuration asks for a pull request of each item. */
  readonly requiresPr: boolean;
  readonly roles: readonly string[];
  /** The address a bare `PROJECT` resolves to where one role is needed. */
  readonly defaultRole: string;
  /** The renames the store's journal records, read only when a name does not resolve. */
  readonly renames?: () => Renames | undefined;
  /** Why the project cannot be read, or null. */
  readonly reason: string | null;
  /** Whether `reason` is an unexpected project read failure, which a retry may clear. */
  readonly gitFailed?: boolean;
}

/**
 * Where a project's default branch came from: the HEAD ref of the checkout's only remote, or `main`
 * when the checkout has no remote or several, or the remote has no HEAD ref. A failed resolution
 * sets `Project.reason`.
 */
type BranchSource = "remote" | "fallback";

/** A checkout's remotes and default branch. */
interface CheckoutBranch {
  readonly remotes: readonly string[];
  readonly remote: string | null;
  readonly branch: string;
  readonly source: BranchSource;
  /** Why the checkout's remotes or default branch could not be read, or null. */
  readonly reason: string | null;
}

/** The remotes of a checkout, in Git's order. */
function checkoutRemotes(git: GitRunner, checkout: string): string[] {
  const remotes = git(checkout, ["remote"]).trim();
  return remotes === "" ? [] : remotes.split("\n");
}

/**
 * The default branch of the primary checkout `checkout`: the branch
 * `refs/remotes/<remote>/HEAD` points to, where `<remote>` is the checkout's only remote, else
 * `main`. Only a ref Git confirms as unset counts as absent; any other failure is the reason.
 */
function defaultBranch(git: GitRunner, checkout: string | null): CheckoutBranch {
  let remotes: readonly string[] = [];
  let remote: string | null = null;
  try {
    if (checkout !== null) {
      remotes = checkoutRemotes(git, checkout);
      remote = remotes.length === 1 ? remotes[0]! : null;
      if (remote !== null) {
        const prefix = `refs/remotes/${remote}/`;
        const target = gitLine(git, checkout, ["symbolic-ref", "--quiet", `${prefix}HEAD`]);
        if (target?.startsWith(prefix) === true && target.length > prefix.length) {
          return {
            branch: target.slice(prefix.length),
            reason: null,
            remote,
            remotes,
            source: "remote",
          };
        }
      }
    }
    return { branch: "main", reason: null, remote, remotes, source: "fallback" };
  } catch (error) {
    return { branch: "main", reason: errorText(error), remote, remotes, source: "fallback" };
  }
}

/**
 * The project checkout's only remote. A checkout without a remote is `remote-missing`; one with
 * several is `remote-ambiguous`, naming them.
 */
export function projectRemote(project: Pick<Project, "remote" | "remotes">): string {
  if (project.remote !== null) {
    return project.remote;
  }
  if (project.remotes.length === 0) {
    throw new StoreError("remote-missing");
  }
  throw new ReasonedStoreError("remote-ambiguous", project.remotes.join(", "));
}

function gitLine(git: GitRunner, checkout: string, args: readonly string[]): string | null {
  try {
    return git(checkout, args).trim();
  } catch (error) {
    if (error instanceof GitError && error.status === 1) {
      return null;
    }
    throw error;
  }
}

/** An unexpected failure reading a project's checkout: the transient `project-git-failed`. */
export function projectGitFailed(error: unknown): ReasonedStoreError {
  return new ReasonedStoreError("project-git-failed", failureReason(errorText(error)));
}

/**
 * The project's checkout. An unexpected failure reading it is the transient `project-git-failed`;
 * a project directory that is missing, outside every repository or outside its checkout is
 * `project-unavailable`.
 */
export function projectCheckout(project: Project): string {
  if (project.reason === null && project.checkout !== null) {
    return project.checkout;
  }
  if (project.gitFailed === true) {
    throw projectGitFailed(project.reason);
  }
  throw new StoreError("project-unavailable");
}

function real(path: string): string | null {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/** The work directory of a project, relative to its checkout. */
export function workDirectory(project: Pick<Project, "within">): string {
  return project.within === "" ? "docs/work" : `${project.within}/docs/work`;
}

/** The work file of an item, relative to its checkout. */
export function workFilePath(project: Pick<Project, "within">, id: string): string {
  return `${workDirectory(project)}/${id}.md`;
}

/**
 * The local ref of the project's default branch. Work-file reads and
 * `work close` read a project's work files and merges from this ref.
 */
export function defaultBranchRef(project: Pick<Project, "branch">): string {
  return `refs/heads/${project.branch}`;
}

/** The project at `path` inside the checkout `checkout`, both real paths. */
function within(checkout: string, path: string): string | null {
  const rel = relative(checkout, path);
  if (rel === "") {
    return "";
  }
  return rel.startsWith("..") || isAbsolute(rel) ? null : rel.split(sep).join("/");
}

/**
 * Every configured project, in ID order, with its checkout resolved through Git. `renames` reads
 * the store's recorded renames for a work file's owner or project that names a former identity.
 */
export function listProjects(
  git: GitRunner,
  layout: Layout,
  renames?: () => Renames | undefined,
): Project[] {
  const branches = new Map<string, CheckoutBranch>();
  const branchOf = (checkout: string | null) => {
    if (checkout === null) {
      return defaultBranch(git, null);
    }
    let found = branches.get(checkout);
    if (found === undefined) {
      found = defaultBranch(git, checkout);
      branches.set(checkout, found);
    }
    return found;
  };
  return Object.entries(layout.config.projects)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([id, entry]) => {
      const location = resolve(layout.root, entry.path);
      let path = location;
      let checkout: string | null = null;
      let top: string | null = null;
      let reason: string | null = null;
      let gitFailed = false;
      try {
        path = real(location) ?? location;
        if (statSync(path, { throwIfNoEntry: false }) === undefined) {
          reason = "project-path-missing";
        } else {
          ({ checkout, top } = worktreeAt(git, path));
        }
      } catch (error) {
        reason = errorText(error);
        gitFailed = !outsideRepository(error);
      }
      const base = {
        defaultRole: entry.defaultRole,
        id,
        name: entry.name,
        path,
        requiresPr: entry.pr?.required === true,
        roles: entry.roles,
        ...(renames === undefined ? {} : { renames }),
      };
      const inside = checkout === null || top === null ? null : within(top, path);
      if (reason === null && (checkout === null || inside === null)) {
        reason = "project-checkout-unavailable";
      }
      const found = branchOf(reason === null ? checkout : null);
      if (found.reason !== null) {
        reason = found.reason;
        gitFailed = true;
      }
      const available = reason === null;
      return {
        ...base,
        branch: found.branch,
        branchSource: found.source,
        checkout: available ? checkout : null,
        ...(gitFailed ? { gitFailed } : {}),
        reason,
        remote: found.remote,
        remotes: found.remotes,
        within: available ? (inside ?? "") : "",
      };
    });
}

/** The project with this ID, or the project a former ID was renamed to. */
export function projectNamed<T extends Pick<Project, "id" | "renames">>(
  projects: readonly T[],
  name: string,
): T {
  const found =
    projects.find((project) => project.id === name) ??
    projects.find((project) => project.renames?.()?.project(name) === project.id);
  if (found === undefined) {
    throw projectUnknown(name);
  }
  return found;
}

/** The project owning an address. */
export function projectOfRole<T extends Pick<Project, "roles">>(
  projects: readonly T[],
  address: string,
): T | undefined {
  return projects.find((project) => project.roles.includes(address));
}

/**
 * The project a working directory belongs to: the deepest project whose directory, in the same Git
 * checkout or one of its linked worktrees, contains `cwd`. Undefined when none does.
 */
export function projectAt(
  git: GitRunner,
  projects: readonly Project[],
  cwd: string,
): Project | undefined {
  let here: string | null;
  try {
    here = real(cwd);
  } catch (error) {
    throw projectGitFailed(error);
  }
  if (here === null) {
    return undefined;
  }
  let worktree: Worktree | null = null;
  try {
    worktree = worktreeAt(git, here);
  } catch (error) {
    if (!outsideRepository(error)) {
      throw projectGitFailed(error);
    }
    // Outside Git: only plain directory containment applies.
  }
  const inside = worktree === null ? null : within(worktree.top, here);
  const matches = projects.filter((project) => {
    if (worktree !== null && inside !== null && project.checkout === worktree.checkout) {
      return (
        project.within === "" ||
        inside === project.within ||
        inside.startsWith(`${project.within}/`)
      );
    }
    return within(project.path, here) !== null;
  });
  // A project of the same repository is nearer than one whose folder holds that repository.
  const same = ({ checkout }: Project) => Number(checkout === worktree?.checkout);
  return matches.sort(
    (left, right) =>
      same(right) - same(left) ||
      right.within.length - left.within.length ||
      right.path.length - left.path.length,
  )[0];
}

/**
 * The project `name` gives, else the one holding the working directory, else the only configured
 * project. Without a name outside every project, with several projects, it is
 * `work-project-required`; an unknown name is `project-unknown`.
 */
export function selectProject(
  git: GitRunner,
  projects: readonly Project[],
  cwd: string,
  name: string | undefined,
): Project {
  if (name !== undefined) {
    return projectNamed(projects, name);
  }
  const project =
    projectAt(git, projects, cwd) ?? (projects.length === 1 ? projects[0] : undefined);
  if (project === undefined) {
    throw new StoreError("work-project-required");
  }
  return project;
}

/** Whether `value` has the form of a work reference: `ID` or `PROJECT:ID`. */
export function isWorkRef(value: string): boolean {
  const at = value.indexOf(":");
  return (
    (at < 0 || (at > 0 && slugProblem(value.slice(0, at)) === null)) &&
    WORK_ID.test(value.slice(at + 1))
  );
}

export interface ItemRef {
  readonly project: Project;
  readonly id: string;
}

/**
 * The one work reference: `PROJECT:WORK_ID`, or a bare ID in the project `selectProject` gives
 * without a name. `value` is well formed: the commands refuse a malformed one as a usage error.
 */
export function resolveItem(
  git: GitRunner,
  projects: readonly Project[],
  cwd: string,
  value: string,
): ItemRef {
  const at = value.indexOf(":");
  const id = at < 0 ? value : value.slice(at + 1);
  return {
    id,
    project: selectProject(git, projects, cwd, at > 0 ? value.slice(0, at) : undefined),
  };
}
