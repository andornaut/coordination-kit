// The workspace of an address that a command names, wherever the command runs.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { slugProblem } from "../core/address.ts";
import type { CommandSpec } from "../core/cli/usage.ts";
import {
  hasProject,
  ProjectAmbiguous,
  workspaceWith,
} from "../core/configuration/findWorkspace.ts";
import { CONFIG_FILE_NAME } from "../core/configuration/layout.ts";
import { ReasonedStoreError, reasonLine } from "../store/types.ts";

/** The root of the one workspace that has `project`, or null; `project-ambiguous` for several. */
export function workspaceNamed(project: string): string | null {
  try {
    return workspaceWith(project);
  } catch (error) {
    if (error instanceof ProjectAmbiguous) {
      const reason = `${error.message}; name the workspace with --root`;
      throw new ReasonedStoreError("project-ambiguous", reasonLine(reason));
    }
    throw error;
  }
}

/** The refusal of a command that runs outside any workspace and names a project that none has. */
export function projectNowhere(code: string, project: string): ReasonedStoreError {
  return new ReasonedStoreError(
    code,
    reasonLine(
      `no workspace below the trustedParents of your configuration has a project ${project}; ` +
        "name the workspace with --root",
    ),
  );
}

/** A positional argument that starts with a project ID, alone or before `/ROLE` or `:WORK_ID`. */
const NAMES_PROJECT = /^\[?(?:ADDRESS|PROJECT|WORK)\b/u;

/** The project that the first positional argument of a command names, or null. */
function namedProject({ forms, options }: CommandSpec, args: readonly string[]): string | null {
  if (!forms.some((form) => form.some((token) => NAMES_PROJECT.test(token)))) {
    return null;
  }
  let first: string | undefined;
  try {
    [first = ""] = parseArgs({ allowPositionals: true, args: [...args], options }).positionals;
  } catch {
    // The command reports its bad arguments.
    return null;
  }
  // A work ID alone is of the project of the working directory.
  const work = forms.some((form) => form.some((token) => /^\[?WORK\b/u.test(token)));
  const project = first.split(/[/:]/u)[0]!;
  return slugProblem(project) !== null || (work && !first.includes(":")) ? null : project;
}

/**
 * The root for a command that was given none: OWN, that of the working directory, unless the command
 * names a project that only another workspace has.
 */
export function rootNamed(own: string, spec: CommandSpec, args: readonly string[]): string {
  const project = namedProject(spec, args);
  if (project === null || hasProject(own, project)) {
    return own;
  }
  const found = workspaceNamed(project);
  if (found === null && !existsSync(join(own, CONFIG_FILE_NAME))) {
    throw projectNowhere("project-unknown", project);
  }
  return found ?? own;
}
