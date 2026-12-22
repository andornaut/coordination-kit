// Every role works in its app's directory in the app's primary checkout, on the default branch.
// Changes are made in worker worktrees at `<app checkout>/.worktrees/<work-id>`; a role has no
// worktree of its own.
import { resolve } from "node:path";

import { splitRoleKey } from "../core/address.ts";
import type { WorkspaceConfig } from "../core/configuration/config.ts";

/**
 * Where a role works and `role join` syncs its skills: its app's directory, absolute under `root`.
 */
export function roleWorkingDirectory(
  root: string,
  config: Pick<WorkspaceConfig, "apps">,
  role: string,
): string {
  return resolve(root, config.apps[splitRoleKey(role).app]!.path);
}

/** A single-role app is grouped with its workspace, a multi-role app under its own checkout. */
function groupDirectory(root: string, config: Pick<WorkspaceConfig, "apps">, role: string): string {
  return config.apps[splitRoleKey(role).app]!.roles.length === 1
    ? root
    : roleWorkingDirectory(root, config, role);
}

/** The saved Codex conversation directory, by which the Codex client groups conversations. */
export const codexNativeDirectory = groupDirectory;

/** Where a launcher starts the role's Claude session, by which the Claude app groups sessions. */
export const claudeLaunchDirectory = groupDirectory;
