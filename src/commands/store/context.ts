import type { Io } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { systemGit } from "../../core/git.ts";
import type { StoreServiceContext } from "../../store/context.ts";
import type { WorkItem } from "../../store/types.ts";
import { isWorkRef, listApps, resolveItem } from "../../work/apps.ts";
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
 * The work reference given as `what`, resolved with the one work resolver: `APP:WORK_ID`, or a
 * bare ID in the app holding the working directory, else in the only app. A malformed one is a
 * usage error.
 */
export function workItem(
  context: StoreServiceContext & { readonly cwd: string },
  what: string,
  value: string,
): WorkItem {
  const git = systemGit(context.env);
  const { app, id } = resolveItem(
    git,
    listApps(git, context.layout),
    context.cwd,
    wellFormed(what, value, isWorkRef, "[APP:]ID, such as ck-0001"),
  );
  return { app: app.id, id };
}

/** A work reference in its stored form, `APP:WORK_ID`, as questions and closed messages record it. */
export function workReference(
  context: StoreServiceContext & { readonly cwd: string },
  what: string,
  value: string,
): string {
  const { app, id } = workItem(context, what, value);
  return `${app}:${id}`;
}
