// The workspace of an address that a command names, wherever the command runs.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { slugProblem } from "../core/address.ts";
import type { CommandSpec } from "../core/cli/usage.ts";
import {
  hasProject,
  isUnreadable,
  otherWorkspacesWith,
  ProjectAmbiguous,
  unreadableRecords,
  unreadableWorkspaces,
  workspaceWith,
} from "../core/configuration/findWorkspace.ts";
import { CONFIG_FILE_NAME } from "../core/configuration/layout.ts";
import { ReasonedStoreError, reasonLine } from "../store/types.ts";

/**
 * The root of the one workspace that has `project`, or null; `project-ambiguous` for several. The
 * one at `own` counts without a record.
 */
export function workspaceNamed(project: string, own?: string): string | null {
  try {
    return workspaceWith(project, own);
  } catch (error) {
    if (error instanceof ProjectAmbiguous) {
      const reason = `run project rename ${project} NEW in one of the workspaces; ${error.message}`;
      throw new ReasonedStoreError("project-ambiguous", reasonLine(reason));
    }
    throw error;
  }
}

/**
 * Refuse project IDs that a workspace other than those at `own` has; `advice` says what to do. Call
 * it before the first write, under `withProjectNames`.
 */
export function refuseTakenProjects(
  projects: readonly string[],
  own: readonly string[],
  advice: string,
): void {
  for (const project of projects) {
    const [other] = otherWorkspacesWith(project, ...own);
    if (other !== undefined) {
      throw new ReasonedStoreError(
        "name-taken",
        reasonLine(`${advice}; another workspace has a project ${project}: ${other}`),
      );
    }
  }
}

/** The workspaces and records that cannot be read, so that they may have a project too, or null. */
export function unreadableNote(): string | null {
  const roots = unreadableWorkspaces();
  const records = unreadableRecords();
  const notes = [
    ...(roots.length === 0
      ? []
      : [
          `${CONFIG_FILE_NAME} cannot be read, so its projects are unknown, in ${roots.join(", ")}`,
        ]),
    ...(records.length === 0 ? [] : [`cannot be read, so delete it: ${records.join(", ")}`]),
  ];
  return notes.length === 0 ? null : notes.join("; ");
}

/** The refusal of a command that runs outside any workspace and names a project that none has. */
export function projectNowhere(code: string, project: string): ReasonedStoreError {
  return new ReasonedStoreError(
    code,
    reasonLine(
      [
        `no workspace that this user has used has a project ${project}; name it with --workspace`,
        unreadableNote() ?? [],
      ]
        .flat()
        .join("; "),
    ),
  );
}

/** A positional argument that starts with a project ID, alone or before `/ROLE` or `:WORK_ID`. */
export const NAMES_PROJECT = /^\[?(?:ADDRESS|PROJECT|WORK)\b/u;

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
 * names a project that only another workspace has. An own configuration that cannot be read may
 * have it, so the command reports that.
 */
export function rootNamed(own: string, spec: CommandSpec, args: readonly string[]): string {
  const project = namedProject(spec, args);
  if (project === null || hasProject(own, project) || isUnreadable(own)) {
    return own;
  }
  const found = workspaceNamed(project);
  if (found === null && !existsSync(join(own, CONFIG_FILE_NAME))) {
    throw projectNowhere("project-unknown", project);
  }
  return found ?? own;
}
