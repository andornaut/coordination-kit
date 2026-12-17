// Briefs are free Markdown in a brief root: the directory an app's own `briefRoot` names, else the
// top-level `briefRoot`, each relative to the root. The root holds the files directly. A role an
// app declares in `roles` must have its own brief, `<role>.md`. The app brief, `<app id>.md`, is
// optional and applies to every role of the app, including the one role of an app without
// declared roles. A session's brief is the app brief followed by the role's own. Coordination Kit
// never reads a brief: `role list` reports the paths and `check` reports a declared role without
// its brief.
import { statSync } from "node:fs";
import { join, resolve } from "node:path";

import { splitRoleKey } from "../address.ts";
import type { WorkspaceConfig } from "./config.ts";

type BriefConfig = Pick<WorkspaceConfig, "apps" | "briefRoot">;

/** The absolute brief root of an app: its own `briefRoot`, else the top-level one, else null. */
export function briefRoot(root: string, config: BriefConfig, app: string): string | null {
  const directory = Object.hasOwn(config.apps, app)
    ? (config.apps[app]!.briefRoot ?? config.briefRoot)
    : config.briefRoot;
  return directory === undefined ? null : resolve(root, directory);
}

/** True for a role an app declares in `roles`, which must have its own brief. */
export function declaredRole(role: string): boolean {
  return splitRoleKey(role).role !== null;
}

function existing(path: string | null): string | null {
  return path !== null && statSync(path, { throwIfNoEntry: false })?.isFile() === true
    ? path
    : null;
}

/** The absolute path of an app's optional brief, whether or not it exists, or null without a root. */
export function appBriefPath(root: string, config: BriefConfig, app: string): string | null {
  const directory = briefRoot(root, config, app);
  return directory === null ? null : join(directory, `${app}.md`);
}

/** An app's brief path when the file exists, else null. */
export function appBrief(root: string, config: BriefConfig, app: string): string | null {
  return existing(appBriefPath(root, config, app));
}

/**
 * The absolute path of a declared role's own brief, whether or not it exists, or null when no
 * brief root applies to its app or the role is an app's implicit one.
 */
export function roleBriefPath(root: string, config: BriefConfig, role: string): string | null {
  const { app, role: name } = splitRoleKey(role);
  const directory = briefRoot(root, config, app);
  return directory === null || name === null ? null : join(directory, `${name}.md`);
}

/** A declared role's own brief path when the file exists, else null. */
export function roleBrief(root: string, config: BriefConfig, role: string): string | null {
  return existing(roleBriefPath(root, config, role));
}
