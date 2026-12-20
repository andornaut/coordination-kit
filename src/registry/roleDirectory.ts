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

/** Codex groups single-role apps by workspace directory and multi-role apps by their checkout. */
export function codexNativeDirectory(
  root: string,
  config: Pick<WorkspaceConfig, "apps">,
  role: string,
): string {
  return config.apps[splitRoleKey(role).app]!.roles.length === 1
    ? root
    : roleWorkingDirectory(root, config, role);
}
