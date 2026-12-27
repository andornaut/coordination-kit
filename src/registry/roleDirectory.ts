// Every role works in its project's directory in the project's primary checkout, on the default
// branch. Changes are made in worker worktrees at `<project checkout>/.worktrees/<work-id>`; a role
// has no worktree of its own.
import { resolve } from "node:path";

import { splitAddress } from "../core/address.ts";
import type { WorkspaceConfig } from "../core/configuration/layout.ts";

/**
 * Where a role works: its project's directory, absolute under `root`.
 */
export function workingDirectory(
  root: string,
  config: Pick<WorkspaceConfig, "projects">,
  address: string,
): string {
  return resolve(root, config.projects[splitAddress(address).project]!.path);
}
