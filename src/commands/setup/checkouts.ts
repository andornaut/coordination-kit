// The checkouts of a workspace: the root's and those of its projects. `init`, `project add` and a
// move give each the lines that Git should ignore.
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { otherWorkspacesOf } from "../../core/configuration/findWorkspace.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import { lstatIfExists } from "../../core/files/durable.ts";
import { type GitRunner, isIgnored, repositoryRoot } from "../../core/git.ts";
import { ensureDirectory, regularFile } from "./scaffold.ts";

/** A checkout of a workspace, and the projects there. */
interface Checkout {
  readonly folder: string;
  readonly projects: readonly string[];
}

/** A configured project whose checkout is missing, cannot be read or is in another workspace too. */
interface UnavailableProject {
  readonly project: string;
  readonly reason:
    "project-checkout-unavailable" | "project-path-missing" | "project-root-conflict";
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
    let checkout: string;
    try {
      if (lstatIfExists(path) === null) {
        unavailable.push({ project: id, reason: "project-path-missing" });
        continue;
      }
      checkout = realpathSync(repositoryRoot(git, realpathSync(path)));
    } catch {
      unavailable.push({ project: id, reason: "project-checkout-unavailable" });
      continue;
    }
    projects.set(checkout, [...(projects.get(checkout) ?? []), id]);
  }
  const checkouts = [...projects].flatMap(([folder, ids]) => {
    if (otherWorkspacesOf(folder, root, from ?? root).length > 0) {
      const reason = "project-root-conflict";
      unavailable.push(...ids.map((project) => ({ project, reason }) as const));
      return [];
    }
    return [{ folder, projects: ids }];
  });
  return { checkouts, unavailable };
}

/** The folder of a project checkout's worker worktrees, one per work item. */
const WORKTREES = ".worktrees/";

/**
 * What the checkout `folder` lacks. `excluded` are the lines for the repository's exclude file
 * `localExclude`: the folder of the worker worktrees and the `own` ones, unless Git already ignores
 * them.
 */
export function checkoutPlan(git: GitRunner, folder: string, own: readonly string[] = []) {
  const excluded = [WORKTREES, ...own]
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
  return { excluded, folder, localExclude };
}

type CheckoutPlan = ReturnType<typeof checkoutPlan>;

/** Write what `checkoutPlan` planned. */
export function applyCheckout({ excluded, localExclude }: CheckoutPlan): void {
  if (localExclude === null) {
    return;
  }
  ensureDirectory(dirname(localExclude));
  const previous = regularFile(localExclude) ? readFileSync(localExclude, "utf8") : "";
  const line = previous.includes("\r\n") ? "\r\n" : "\n";
  const prefix = previous === "" || previous.endsWith("\n") ? "" : line;
  const lines = excluded.map((pattern) => `${pattern}${line}`).join("");
  appendFileSync(localExclude, `${prefix}${lines}`, { mode: 0o644 });
}

/** The file that `applyCheckout` changes, if any. */
export const checkoutFiles = ({ localExclude }: Pick<CheckoutPlan, "localExclude">) =>
  localExclude === null ? [] : [{ action: "update", path: localExclude }];
