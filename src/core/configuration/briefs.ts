// A role's brief is free Markdown at a path derived from the configuration: `<root>/docs/roles/`
// holds `<role>.md` for a role of a multi-role app and `<app id>.md` for a single-role app, where
// `<root>` is `briefRoot` when set, else the app's directory. Coordination Kit never reads a brief:
// `role list` reports its path and `check` reports a missing one.
import { statSync } from "node:fs";
import { join, resolve } from "node:path";

import { splitRoleKey } from "../address.ts";
import type { WorkspaceConfig } from "./config.ts";

/** The directory under a brief root that holds the briefs. */
export const BRIEF_DIRECTORY = join("docs", "roles");

/** The absolute path of a configured role's brief under `root`, whether or not it exists. */
export function roleBriefPath(
  root: string,
  config: Pick<WorkspaceConfig, "apps" | "briefRoot">,
  role: string,
): string {
  const { app, role: name } = splitRoleKey(role);
  const directory = resolve(root, config.briefRoot ?? config.apps[app]!.path);
  return join(directory, BRIEF_DIRECTORY, `${name ?? app}.md`);
}

/** A configured role's brief path when the file exists, else null. */
export function roleBrief(
  root: string,
  config: Pick<WorkspaceConfig, "apps" | "briefRoot">,
  role: string,
): string | null {
  const path = roleBriefPath(root, config, role);
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true ? path : null;
}
