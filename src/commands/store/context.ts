import { itemName } from "../../core/address.ts";
import type { Io } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { systemGit } from "../../core/git.ts";
import type { StoreServiceContext } from "../../store/context.ts";
import type { WorkItem } from "../../store/types.ts";
import { isWorkRef, listProjects, resolveItem } from "../../work/projects.ts";
import { systemClock, verbFamily, wellFormed } from "../args.ts";

/** Service context with the coordinator layout and the caller's working directory. */
export function storeContext(
  io: Io,
  root: string,
): StoreServiceContext & {
  readonly cwd: string;
} {
  return {
    clock: systemClock,
    cwd: io.cwd,
    ...(io.entry === undefined ? {} : { entry: io.entry }),
    env: io.env,
    layout: loadLayout(root),
  };
}

/** The store verbs' wrapper over `storeContext`. */
export const storeVerb = verbFamily(storeContext);

/**
 * The work reference given as `what`, resolved with the one work resolver: `PROJECT:WORK_ID`, or a
 * bare ID in the project holding the working directory, else in the only project. A malformed one
 * is a usage error.
 */
export function workItem(
  context: StoreServiceContext & { readonly cwd: string },
  what: string,
  value: string,
): WorkItem {
  const git = systemGit(context.env);
  const { id, project } = resolveItem(
    git,
    listProjects(git, context.layout),
    context.cwd,
    wellFormed(what, value, isWorkRef, "[PROJECT:]ID, such as ck-0001"),
  );
  return { id, project: project.id };
}

/** A work reference in its stored form, `PROJECT:WORK_ID`, as messages to an item record it. */
export function workReference(
  context: StoreServiceContext & { readonly cwd: string },
  what: string,
  value: string,
): string {
  const { id, project } = workItem(context, what, value);
  return itemName(project, id);
}
