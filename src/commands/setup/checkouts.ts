// The checkouts of a workspace: the root's and those of its projects. `init`, `project add` and a
// move give each its link to the workspace and the lines that Git should ignore.
import { appendFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { type Layout, STATE_DIR_NAME } from "../../core/configuration/layout.ts";
import {
  linkedWorkspace,
  linkFile,
  workspaceOf,
  WorkspaceUnknown,
  writeLink,
} from "../../core/configuration/workspaceLink.ts";
import { type GitRunner, isIgnored, repositoryRoot } from "../../core/git.ts";
import type { File } from "./initText.ts";
import { ensureDirectory, regularFile } from "./scaffold.ts";

/** A checkout of a workspace, and the projects there. */
interface Checkout {
  readonly folder: string;
  readonly projects: readonly string[];
}

/**
 * A configured project whose checkout is missing, cannot be read or is not known to be this
 * workspace's.
 */
interface UnavailableProject {
  readonly project: string;
  readonly reason:
    | "project-checkout-unavailable"
    | "project-path-missing"
    | "project-root-conflict"
    | "workspace-unknown";
}

/**
 * Why the workspace at `root` must leave the checkout `folder` alone, or null; `from` gives it up.
 */
function foreign(
  root: string,
  folder: string,
  from: string | undefined,
): UnavailableProject["reason"] | null {
  try {
    const owner = folder === root ? null : workspaceOf(folder);
    return owner === null || owner === root || owner === from ? null : "project-root-conflict";
  } catch (error) {
    if (error instanceof WorkspaceUnknown) {
      return "workspace-unknown";
    }
    throw error;
  }
}

/**
 * The checkouts of a workspace: the root, then each other project checkout in configuration order.
 * `from` is the root of a workspace whose checkouts move to this one.
 */
export function workspaceCheckouts(
  git: GitRunner,
  layout: Pick<Layout, "config" | "root">,
  from?: string,
): { checkouts: Checkout[]; unavailable: UnavailableProject[] } {
  const root = realpathSync(layout.root);
  const projects = new Map<string, string[]>([[root, []]]);
  const unavailable: UnavailableProject[] = [];
  for (const id of Object.keys(layout.config.projects)) {
    const path = resolve(root, layout.config.projects[id]!.path);
    if (!existsSync(path)) {
      unavailable.push({ project: id, reason: "project-path-missing" });
      continue;
    }
    let checkout: string;
    try {
      checkout = realpathSync(repositoryRoot(git, realpathSync(path)));
    } catch {
      unavailable.push({ project: id, reason: "project-checkout-unavailable" });
      continue;
    }
    projects.set(checkout, [...(projects.get(checkout) ?? []), id]);
  }
  const checkouts = [...projects].flatMap(([folder, ids]) => {
    const reason = foreign(root, folder, from);
    if (reason !== null) {
      unavailable.push(...ids.map((project) => ({ project, reason })));
      return [];
    }
    return [{ folder, projects: ids }];
  });
  return { checkouts, unavailable };
}

/** The folder of a project checkout's worker worktrees, one per work item. */
const WORKTREES = ".worktrees/";

/**
 * What the checkout `folder` of the workspace at `root` lacks. `excluded` are the lines for the
 * repository's exclude file `localExclude`: the folder of the worker worktrees, unless Git already
 * ignores it. A checkout other than the root also gets its link to the workspace, in a state folder
 * that Git is to ignore.
 */
export function checkoutPlan(git: GitRunner, folder: string, root: string) {
  const linked = folder === root ? null : linkedWorkspace(folder);
  const link =
    folder === root
      ? null
      : {
          action: linked === null ? "create" : linked === root ? "preserve" : "update",
          path: linkFile(folder),
        };
  const excluded = [WORKTREES, ...(link === null ? [] : [`${STATE_DIR_NAME}/`])]
    .filter((name) => !isIgnored(git, folder, name))
    .map((name) => `/${name}`);
  const localExclude =
    excluded.length === 0
      ? null
      : git(folder, [
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          "info/exclude",
        ]).trimEnd();
  return { excluded, folder, link, localExclude, root };
}

type CheckoutPlan = ReturnType<typeof checkoutPlan>;

/** Write what `checkoutPlan` planned. */
export function applyCheckout({ excluded, folder, link, localExclude, root }: CheckoutPlan): void {
  if (localExclude !== null) {
    ensureDirectory(dirname(localExclude));
    const previous = regularFile(localExclude) ? readFileSync(localExclude, "utf8") : "";
    const line = previous.includes("\r\n") ? "\r\n" : "\n";
    const prefix = previous === "" || previous.endsWith("\n") ? "" : line;
    const lines = excluded.map((pattern) => `${pattern}${line}`).join("");
    appendFileSync(localExclude, `${prefix}${lines}`, { mode: 0o644 });
  }
  if (link !== null && link.action !== "preserve") {
    writeLink(folder, root);
  }
}

/** What `applyCheckout` does with each file, a link that was right already included. */
export const checkoutFiles = ({
  link,
  localExclude,
}: Pick<CheckoutPlan, "link" | "localExclude">): File[] => [
  ...(link === null ? [] : [link]),
  ...(localExclude === null ? [] : [{ action: "update", path: localExclude }]),
];
