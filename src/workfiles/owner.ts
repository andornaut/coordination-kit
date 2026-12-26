import { join } from "node:path";

import type { ProjectRoles } from "../core/address.ts";
import { type FrontMatterValue, readWorkFiles } from "./files.ts";

/** A project as owner resolution reads it. */
export interface OwnerProject extends ProjectRoles {
  readonly id: string;
  /** The renames the store's journal records, read only when a name does not resolve. */
  readonly renames?: () => { readonly address: (name: string) => string } | undefined;
}

/**
 * The address of the role NAME of a project. A former name reads as its current one. Null when the
 * project has no such role.
 */
export function roleAddress(project: OwnerProject, name: string): string | null {
  const address = `${project.id}/${name}`;
  if (project.roles.includes(address)) {
    return address;
  }
  const renamed = project.renames?.()?.address(address) ?? address;
  return project.roles.includes(renamed) ? renamed : null;
}

/**
 * Resolve the work-file owner to a role of its project: the one that `role` names, null unless the
 * project has it, else the project's default role.
 */
export function workOwner(
  project: OwnerProject,
  fields: Readonly<Record<string, FrontMatterValue>>,
): string | null {
  // A present role is explicit: one that names no role of the project resolves to none.
  if (Object.hasOwn(fields, "role")) {
    const { role } = fields;
    return typeof role === "string" ? roleAddress(project, role) : null;
  }
  return project.defaultRole;
}

/**
 * The work files under `root` whose `role` is one of `from`, with that line naming `to`, or without
 * it for null, so that they belong to the project's default role.
 */
export function renamedOwners(
  root: string,
  from: readonly string[],
  to: string | null,
): { readonly path: string; readonly text: string }[] {
  return readWorkFiles(root).flatMap(({ frontMatter, path, text }) => {
    const role = frontMatter?.fields.role;
    if (typeof role !== "string" || !from.includes(role)) {
      return [];
    }
    const lines = text.split("\n");
    const at = lines.findIndex((line) => line.startsWith("role:"));
    lines.splice(at, 1, ...(to === null ? [] : [`role: ${to}`]));
    return [{ path: join(root, path), text: lines.join("\n") }];
  });
}
