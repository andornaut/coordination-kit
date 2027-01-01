// What an item asks for besides its work: a plan that the user approved, a review that passed, and a pull
// request that a person merged. Its work file asks for them with the fields `plan`, `review` and `pr`, its
// project with `required` in the settings of the same name.
import type { Layout } from "../core/configuration/layout.ts";
import type { WorkRecord } from "../store/work-records/work.ts";
import { type PlanState, planState } from "../workfiles/files.ts";
import type { CommittedWorkFile } from "./committed.ts";
import type { Project } from "./projects.ts";

export type Need = "plan" | "pr" | "review";

interface Item {
  readonly project: Pick<Project, "id">;
  readonly file: Pick<CommittedWorkFile, "fields" | "status" | "text">;
}

/** Whether the project asks for NEED in each of its items. */
export const projectRequires = ({ config }: Layout, project: string, need: Need): boolean =>
  config.projects[project]?.[need]?.required === true;

/** Whether the item needs NEED: its file or its project asks for it, and it is not closed or given up. */
export function needs(
  layout: Layout,
  { file, project }: Item,
  record: WorkRecord | null,
  need: Need,
): boolean {
  return (
    record?.finishedAt == null &&
    file.status !== "cancelled" &&
    file.status !== "superseded" &&
    (file.fields[need] !== undefined || projectRequires(layout, project.id, need))
  );
}

/** Where the plan that the item needs stands; null for an item that needs none. */
export const planOf = (layout: Layout, item: Item, record: WorkRecord | null): PlanState | null =>
  needs(layout, item, record, "plan") ? planState(item.file) : null;
