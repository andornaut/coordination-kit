import type { Io } from "../../core/cli/io.ts";
import { loadExternalLayout } from "../../core/configuration/external.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { systemGit } from "../../core/git.ts";
import type { StoreServiceContext } from "../../store/context.ts";
import type { WorkItem } from "../../store/types.ts";
import { listApps, resolveItem } from "../../work/apps.ts";
import { systemClock, verbFamily } from "../args.ts";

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
    env: io.env,
    layout:
      io.externalRoot === undefined ? loadLayout(root) : loadExternalLayout(root, io.externalRoot),
  };
}

/** The store verbs' wrapper over `storeContext`. */
export const storeVerb = verbFamily("store", storeContext);

/**
 * A work reference resolved with the one work resolver: `APP:WORK_ID`, or a bare ID in the app
 * holding the working directory, else in the only app. A malformed ID is `invalid-work`.
 */
export function workItem(
  context: StoreServiceContext & { readonly cwd: string },
  value: string,
): WorkItem {
  const git = systemGit(context.env);
  const { app, id } = resolveItem(
    git,
    listApps(git, context.layout),
    context.cwd,
    value,
    "invalid-work",
  );
  return { app: app.id, id };
}

/** A work reference in its stored form, `APP:WORK_ID`, as holds and closed messages record it. */
export function workReference(
  context: StoreServiceContext & { readonly cwd: string },
  value: string,
): string {
  const { app, id } = workItem(context, value);
  return `${app}:${id}`;
}
