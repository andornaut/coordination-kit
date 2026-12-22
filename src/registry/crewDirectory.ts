// Every crew works in its app's directory in the app's primary checkout, on the default branch.
// Changes are made in worker worktrees at `<app checkout>/.worktrees/<work-id>`; a crew has no
// worktree of its own.
import { resolve } from "node:path";

import { splitCrewKey } from "../core/address.ts";
import type { WorkspaceConfig } from "../core/configuration/config.ts";

/**
 * Where a crew works and `crew join` syncs its skills: its app's directory, absolute under `root`.
 */
export function crewWorkingDirectory(
  root: string,
  config: Pick<WorkspaceConfig, "apps">,
  crew: string,
): string {
  return resolve(root, config.apps[splitCrewKey(crew).app]!.path);
}

/** A single-crew app is grouped with its workspace, a multi-crew app under its own checkout. */
function groupDirectory(root: string, config: Pick<WorkspaceConfig, "apps">, crew: string): string {
  return config.apps[splitCrewKey(crew).app]!.crews.length === 1
    ? root
    : crewWorkingDirectory(root, config, crew);
}

/** The saved Codex conversation directory, by which the Codex client groups conversations. */
export const codexNativeDirectory = groupDirectory;

/** Where a launcher starts the crew's Claude session, by which the Claude app groups sessions. */
export const claudeLaunchDirectory = groupDirectory;
