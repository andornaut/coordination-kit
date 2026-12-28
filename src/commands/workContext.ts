// What the commands that read or change work items run against.
import type { Io } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { localGit } from "../core/git.ts";
import { journalRenames } from "../store/context.ts";
import type { WorkContext } from "../work/context.ts";
import { isWorkRef, listProjects } from "../work/projects.ts";
import { systemClock, wellFormed } from "./args.ts";

export function workContext(io: Io, root: string): WorkContext {
  const git = localGit(io.env);
  const layout = loadLayout(root);
  return {
    clock: systemClock,
    cwd: io.cwd,
    projects: listProjects(git, layout, journalRenames(layout)),
    ...(io.entry === undefined ? {} : { entry: io.entry }),
    env: io.env,
    git,
    layout,
  };
}

/** A work reference given as `what`, well formed: a malformed one is a usage error. */
export function workRef(what: string, value: string): string {
  return wellFormed(what, value, isWorkRef, "[PROJECT:]ID, such as ck-0001");
}
