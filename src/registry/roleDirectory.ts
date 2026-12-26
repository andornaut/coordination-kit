// Every role works in its project's directory in the project's primary checkout, on the default
// branch. Changes are made in worker worktrees at `<project checkout>/.worktrees/<work-id>`; a role
// has no worktree of its own.
import { resolve } from "node:path";

import { splitAddress } from "../core/address.ts";
import type { WorkspaceConfig } from "../core/configuration/config.ts";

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

/**
 * A single-role project is grouped with its workspace, a multi-role project under its own checkout.
 */
function groupDirectory(
  root: string,
  config: Pick<WorkspaceConfig, "projects">,
  address: string,
): string {
  return config.projects[splitAddress(address).project]!.roles.length === 1
    ? root
    : workingDirectory(root, config, address);
}

/** The saved Codex conversation directory, by which the Codex client groups conversations. */
export const codexNativeDirectory = groupDirectory;

/** Where a launcher starts the role's Claude session, by which the Claude app groups sessions. */
export const claudeLaunchDirectory = groupDirectory;
