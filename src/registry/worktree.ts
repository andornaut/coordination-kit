// Every role works in its app's directory in the app's primary checkout, on the default branch.
// Changes are made in worker worktrees at `<app checkout>/.worktrees/<work-id>`; a role has no
// worktree of its own.
import { resolve } from "node:path";

import { splitRoleKey } from "../core/address.ts";
import type { WorkspaceConfig } from "../core/configuration/config.ts";
import type { GitRunner } from "../core/git.ts";

/**
 * Where a role works, `join` syncs its skills and a wake looks for its Codex conversation: its
 * app's directory, absolute under `root`.
 *
 * CLEANUP (added 2026-12-18): drop the unused Git parameter once `store/messages/wake.ts` stops
 * passing it; it is kept so that caller needs no change in ck-0207.
 */
export function roleWorkingDirectory(
  _git: GitRunner,
  root: string,
  config: Pick<WorkspaceConfig, "apps">,
  role: string,
): string {
  return resolve(root, config.apps[splitRoleKey(role).app]!.path);
}
