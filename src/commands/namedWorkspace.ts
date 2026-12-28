// The workspace that has a project, and the refusals of a project that none or several have.
import {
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
