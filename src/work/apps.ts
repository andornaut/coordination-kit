// The configured apps as work sees them. An app is a directory inside some Git checkout, and
// several apps may share one checkout. Each app keeps its work files in `<app path>/docs/work/`
// on its checkout's default branch, and its store records under the app ID.
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { currentName, type Layout } from "../core/configuration/layout.ts";
import { type GitRunner, outsideRepository, repositoryRoot } from "../core/git.ts";
import type { WorkFileTarget } from "../store/decisions/decisionLine.ts";
import type { Renames } from "../store/renames.ts";
import { ReasonedStoreError, StoreError } from "../store/types.ts";
import { errorText, failureReason } from "./failure.ts";

/** The IDs an item may carry, including tasks proposed before Coordination Kit 20. */
export const ITEM_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface App {
  readonly id: string;
  readonly name: string;
  /** The absolute app directory, resolved through symbolic links when it exists. */
  readonly path: string;
  /** The main checkout holding the app, or null when it cannot be read. */
  readonly checkout: string | null;
  /** The checkout's default branch, as `defaultBranch` describes. */
  readonly branch: string;
  /** Where `branch` came from. */
  readonly branchSource: BranchSource;
  /** The remote that publishes the default branch, `origin` unless the configuration names another. */
  readonly remote: string;
  /** The app directory relative to its checkout: `""` at the checkout root, `/` separated. */
  readonly within: string;
  readonly roles: readonly string[];
  /** The role key `--default-role` resolves `APP` to, and a proposal's owner without `--owner`. */
  readonly defaultRole: string;
  /** The configuration's former app IDs and role keys with their current names. */
  readonly renamed?: Readonly<Record<string, string>>;
  /** The renames the store's journal records, read only when a name does not resolve. */
  readonly renames?: () => Renames | undefined;
  /** Why the app cannot be read, or null. */
  readonly reason: string | null;
  /**
   * Whether `reason` is a Git failure reading an app directory inside a repository, which a retry
   * may clear.
   */
  readonly gitFailed?: boolean;
}

/** The remote that publishes each app's default branch: the configured `remote`, else `origin`. */
export function remoteName(layout: Pick<Layout, "config">): string {
  return layout.config.remote ?? "origin";
}

/**
 * Where an app's default branch came from: the deprecated `defaultBranch`, the remote's HEAD ref,
 * the primary checkout's current branch without a remote, or `main` when the remote has no HEAD
 * ref or nothing can be read.
 */
export type BranchSource = "configured" | "remote" | "current" | "fallback";

/**
 * The default branch of the primary checkout `checkout`: the configured `defaultBranch`, else the
 * branch `refs/remotes/<remote>/HEAD` points to, else, when the checkout has no such remote, its
 * current branch, else `main`. A ref that cannot be read counts as unset.
 */
export function defaultBranch(
  git: GitRunner,
  layout: Pick<Layout, "config">,
  checkout: string | null,
): { readonly branch: string; readonly source: BranchSource } {
  // CLEANUP (added 2026-12-17): Coordination Kit 21 removes `defaultBranch`; drop this override.
  const configured = layout.config.defaultBranch;
  if (configured !== undefined) {
    return { branch: configured, source: "configured" };
  }
  if (checkout !== null) {
    const remote = remoteName(layout);
    const prefix = `refs/remotes/${remote}/`;
    const target = gitLine(git, checkout, ["symbolic-ref", "--quiet", `${prefix}HEAD`]);
    if (target?.startsWith(prefix) === true && target.length > prefix.length) {
      return { branch: target.slice(prefix.length), source: "remote" };
    }
    if (!hasRemote(git, checkout, remote)) {
      const current = gitLine(git, checkout, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
      if (current !== null && current !== "") {
        return { branch: current, source: "current" };
      }
    }
  }
  return { branch: "main", source: "fallback" };
}

/** Whether the checkout configures the remote; one that cannot be read counts as configured. */
export function hasRemote(git: GitRunner, checkout: string, remote: string): boolean {
  const remotes = gitLine(git, checkout, ["remote"]);
  return remotes === null || remotes.split("\n").includes(remote);
}

function gitLine(git: GitRunner, checkout: string, args: readonly string[]): string | null {
  try {
    return git(checkout, args).trim();
  } catch {
    return null;
  }
}

/** A Git failure reading an app's checkout: the transient `app-git-failed`. */
export function appGitFailed(error: unknown): ReasonedStoreError {
  return new ReasonedStoreError("app-git-failed", failureReason(errorText(error)));
}

/**
 * The app's checkout. A Git failure reading it is the transient `app-git-failed`; an app directory
 * that is missing, outside every repository or outside its checkout is `app-unavailable`.
 */
export function appCheckout(app: App): string {
  if (app.reason === null && app.checkout !== null) {
    return app.checkout;
  }
  if (app.gitFailed === true) {
    throw appGitFailed(app.reason);
  }
  throw new StoreError("app-unavailable");
}

function real(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** The work directory of an app, relative to its checkout. */
export function workDirectory(app: Pick<App, "within">): string {
  return app.within === "" ? "docs/work" : `${app.within}/docs/work`;
}

/** The work file of an item, relative to its checkout. */
export function workFilePath(app: Pick<App, "within">, id: string): string {
  return `${workDirectory(app)}/${id}.md`;
}

/**
 * The local ref of the app's default branch. Work-file reads, AI review, ready and verify all read
 * an app's work files, review policy and merges from this ref.
 */
export function defaultBranchRef(app: Pick<App, "branch">): string {
  return `refs/heads/${app.branch}`;
}

/** The app at `path` inside the checkout `checkout`, both real paths. */
function within(checkout: string, path: string): string | null {
  const rel = relative(checkout, path);
  if (rel === "") {
    return "";
  }
  return rel.startsWith("..") || isAbsolute(rel) ? null : rel.split(sep).join("/");
}

/**
 * Every configured app, in ID order, with its checkout resolved through Git. `renames` reads the
 * store's recorded renames for a work file's owner or app that names a former identity.
 */
export function listApps(
  git: GitRunner,
  layout: Layout,
  renames?: () => Renames | undefined,
): App[] {
  const { renamed } = layout.config;
  const branches = new Map<string, ReturnType<typeof defaultBranch>>();
  const branchOf = (checkout: string | null) => {
    if (checkout === null) {
      return defaultBranch(git, layout, null);
    }
    let found = branches.get(checkout);
    if (found === undefined) {
      found = defaultBranch(git, layout, checkout);
      branches.set(checkout, found);
    }
    return found;
  };
  return Object.entries(layout.config.apps)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([id, entry]) => {
      const location = resolve(layout.root, entry.path);
      const path = real(location) ?? location;
      const base = {
        defaultRole: entry.defaultRole,
        id,
        name: entry.name,
        path,
        remote: remoteName(layout),
        roles: entry.roles,
        ...(renamed === undefined ? {} : { renamed }),
        ...(renames === undefined ? {} : { renames }),
      };
      let checkout: string | null = null;
      let top: string | null = null;
      let reason: string | null = null;
      let gitFailed = false;
      if (!existsSync(path)) {
        reason = "app-path-missing";
      } else {
        try {
          checkout = real(repositoryRoot(git, path));
          top = real(git(path, ["rev-parse", "--show-toplevel"]).trim());
        } catch (error) {
          reason = error instanceof Error ? error.message : String(error);
          gitFailed = !outsideRepository(error);
        }
      }
      const inside = checkout === null || top === null ? null : within(top, path);
      if (reason === null && (checkout === null || inside === null)) {
        reason = "app-checkout-unavailable";
      }
      const { branch, source } = branchOf(reason === null ? checkout : null);
      return {
        ...base,
        branch,
        branchSource: source,
        checkout: reason === null ? checkout : null,
        ...(gitFailed ? { gitFailed } : {}),
        reason,
        within: inside ?? "",
      };
    });
}

/** The app with this ID, or the app a former ID was renamed to. */
export function appNamed<T extends Pick<App, "id" | "renamed" | "renames">>(
  apps: readonly T[],
  name: string,
): T {
  const found =
    apps.find((app) => app.id === name) ??
    apps.find((app) => currentName(app, name, "app") === app.id) ??
    apps.find((app) => app.renames?.()?.app(currentName(app, name, "app")) === app.id);
  if (found === undefined) {
    throw new StoreError("app-unknown");
  }
  return found;
}

/** The app owning a role key. */
export function appOfRoleKey<T extends Pick<App, "roles">>(
  apps: readonly T[],
  role: string,
): T | undefined {
  return apps.find((app) => app.roles.includes(role));
}

/**
 * The app a working directory belongs to: the deepest app whose directory, in the same Git
 * checkout or one of its linked worktrees, contains `cwd`. Undefined when none does.
 */
export function appAt(git: GitRunner, apps: readonly App[], cwd: string): App | undefined {
  const here = real(cwd);
  if (here === null) {
    return undefined;
  }
  let checkout: string | null = null;
  let top: string | null = null;
  try {
    checkout = real(repositoryRoot(git, here));
    top = real(git(here, ["rev-parse", "--show-toplevel"]).trim());
  } catch {
    // Outside Git: only plain directory containment applies.
  }
  const inside = top === null ? null : within(top, here);
  const matches = apps.filter((app) => {
    if (checkout !== null && inside !== null && app.checkout === checkout) {
      return app.within === "" || inside === app.within || inside.startsWith(`${app.within}/`);
    }
    return within(app.path, here) !== null;
  });
  return matches.sort((left, right) => right.within.length - left.within.length)[0];
}

export interface ItemRef {
  readonly app: App;
  readonly id: string;
}

/**
 * The one work reference: `APP:WORK_ID`, or a bare ID in the app holding the working directory,
 * else in the only configured app. A bare ID outside every app, with several apps, is
 * `work-app-required`; an unknown app is `app-unknown`; a malformed ID is `code`.
 */
export function resolveItem(
  git: GitRunner,
  apps: readonly App[],
  cwd: string,
  value: string,
  code = "invalid-work-id",
): ItemRef {
  const at = value.indexOf(":");
  const id = at < 0 ? value : value.slice(at + 1);
  if (!ITEM_ID.test(id) || at === 0) {
    throw new StoreError(code);
  }
  if (at > 0) {
    return { app: appNamed(apps, value.slice(0, at)), id };
  }
  const app = appAt(git, apps, cwd) ?? (apps.length === 1 ? apps[0] : undefined);
  if (app === undefined) {
    throw new StoreError("work-app-required");
  }
  return { app, id };
}

/**
 * `<app path>/docs/work/<work>.md` in the main checkout of `app`, where `question answer` writes a
 * decision line. Refuses as appCheckout does when the checkout cannot be read,
 * `app-unavailable` when its branch cannot be read, `main-checkout-not-main` when that checkout is
 * not on the default branch, and `work-file-missing` when the file is absent.
 */
export function mainWorkFile(git: GitRunner, app: App, work: string): WorkFileTarget {
  const checkout = appCheckout(app);
  let branch: string;
  try {
    branch = git(checkout, ["symbolic-ref", "--quiet", "--short", "HEAD"]).trim();
  } catch {
    throw new StoreError("app-unavailable");
  }
  if (branch !== app.branch) {
    throw new StoreError("main-checkout-not-main");
  }
  const path = join(checkout, workFilePath(app, work));
  if (!existsSync(path)) {
    throw new StoreError("work-file-missing");
  }
  if (!lstatSync(path).isFile()) {
    throw new StoreError("work-file-not-regular");
  }
  return { checkout, path };
}
