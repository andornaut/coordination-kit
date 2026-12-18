// Every role works in its app's directory in the app's primary checkout, on the default branch.
// Changes are made in worker worktrees at `<app checkout>/.worktrees/<work-id>`; a role has no
// worktree of its own.
import { resolve } from "node:path";

import { splitRoleKey } from "../core/address.ts";
import type { WorkspaceConfig } from "../core/configuration/config.ts";

/**
 * Where a role works, `role join` syncs its skills and a wake looks for its Codex conversation: its
 * app's directory, absolute under `root`.
 */
export function roleWorkingDirectory(
  root: string,
  config: Pick<WorkspaceConfig, "apps">,
  role: string,
): string {
  return resolve(root, config.apps[splitRoleKey(role).app]!.path);
}
