// The configured projects as work sees them. A project is a directory inside some Git checkout, and
// several projects may share one checkout. Each project keeps its work files in `<project
// path>/docs/work/` on its checkout's default branch, and its store records under the project ID.
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { slugProblem } from "../core/address.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { type GitRunner, outsideRepository, type Worktree, worktreeAt } from "../core/git.ts";
import { WORK_ID } from "../core/ids.ts";
import type { Renames } from "../store/renames.ts";
import { projectUnknown, ReasonedStoreError, StoreError } from "../store/types.ts";
import { errorText, failureReason } from "./failure.ts";

/** The IDs a work file may carry; a store record needs a work ID. */
export const ITEM_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface Project {
  readonly id: string;
  readonly name: string;
  /** The absolute project directory, resolved through symbolic links when it exists. */
  readonly path: string;
  /** The main checkout holding the project, or null when it cannot be read. */
  readonly checkout: string | null;
  /** The checkout's default branch, as `defaultBranch` describes. */
  readonly branch: string;
  /** Where `branch` came from. */
  readonly branchSource: BranchSource;
  /** The checkout's Git remotes, in Git's order; empty when none or the checkout cannot be read. */
  readonly remotes: readonly string[];
  /** The checkout's only remote, which publishes the default branch; null with none or several. */
  readonly remote: string | null;
  /** The project directory relative to its checkout: `""` at the checkout root, `/` separated. */
  readonly within: string;
  readonly roles: readonly string[];
  /** The address a bare `PROJECT` resolves to where one role is needed. */
  readonly defaultRole: string;
  /** The renames the store's journal records, read only when a name does not resolve. */
  readonly renames?: () => Renames | undefined;
  /** Why the project cannot be read, or null. */
  readonly reason: string | null;
  /**
   * Whether `reason` is a Git failure reading a project directory inside a repository, which a
   * retry may clear.
   */
  readonly gitFailed?: boolean;
}

/**
 * Where a project's default branch came from: the HEAD ref of the checkout's only remote, or `main`
 * when the checkout has no remote or several, the remote has no HEAD ref, or nothing can be read.
 */
type BranchSource = "remote" | "fallback";

/** A checkout's remotes and default branch. */
interface CheckoutBranch {
  readonly remotes: readonly string[];
  readonly remote: string | null;
  readonly branch: string;
  readonly source: BranchSource;
}

/** The remotes of a checkout, in Git's order; none when they cannot be read. */
function checkoutRemotes(git: GitRunner, checkout: string): string[] {
  const remotes = gitLine(git, checkout, ["remote"]);
  return remotes === null || remotes === "" ? [] : remotes.split("\n");
}

/**
 * The default branch of the primary checkout `checkout`: the branch
 * `refs/remotes/<remote>/HEAD` points to, where `<remote>` is the checkout's only remote, else
 * `main`. A ref that cannot be read counts as unset.
 */
function defaultBranch(git: GitRunner, checkout: string | null): CheckoutBranch {
  const remotes = checkout === null ? [] : checkoutRemotes(git, checkout);
  const remote = remotes.length === 1 ? remotes[0]! : null;
  if (checkout !== null && remote !== null) {
    const prefix = `refs/remotes/${remote}/`;
    const target = gitLine(git, checkout, ["symbolic-ref", "--quiet", `${prefix}HEAD`]);
    if (target?.startsWith(prefix) === true && target.length > prefix.length) {
      return { branch: target.slice(prefix.length), remote, remotes, source: "remote" };
    }
  }
  return { branch: "main", remote, remotes, source: "fallback" };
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
  } catch {
    return null;
  }
}

/** A Git failure reading a project's checkout: the transient `project-git-failed`. */
export function projectGitFailed(error: unknown): ReasonedStoreError {
  return new ReasonedStoreError("project-git-failed", failureReason(errorText(error)));
}

/**
 * The project's checkout. A Git failure reading it is the transient `project-git-failed`; a project
 * directory that is missing, outside every repository or outside its checkout is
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
  } catch {
    return null;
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
      const path = real(location) ?? location;
      const base = {
        defaultRole: entry.defaultRole,
        id,
        name: entry.name,
        path,
        roles: entry.roles,
        ...(renames === undefined ? {} : { renames }),
      };
      let checkout: string | null = null;
      let top: string | null = null;
      let reason: string | null = null;
      let gitFailed = false;
      if (!existsSync(path)) {
        reason = "project-path-missing";
      } else {
        try {
          ({ checkout, top } = worktreeAt(git, path));
        } catch (error) {
          reason = errorText(error);
          gitFailed = !outsideRepository(error);
        }
      }
      const inside = checkout === null || top === null ? null : within(top, path);
      if (reason === null && (checkout === null || inside === null)) {
        reason = "project-checkout-unavailable";
      }
      const { branch, remote, remotes, source } = branchOf(reason === null ? checkout : null);
      return {
        ...base,
        branch,
        branchSource: source,
        checkout: reason === null ? checkout : null,
        ...(gitFailed ? { gitFailed } : {}),
        reason,
        remote,
        remotes,
        within: inside ?? "",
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
  const here = real(cwd);
  if (here === null) {
    return undefined;
  }
  let worktree: Worktree | null = null;
  try {
    worktree = worktreeAt(git, here);
  } catch {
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
  return matches.sort((left, right) => right.within.length - left.within.length)[0];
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
