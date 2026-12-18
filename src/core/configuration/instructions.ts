// Instructions are free Markdown in an instructions root: the directory an app's own
// `instructionsRoot` names, else the top-level `instructionsRoot`, else `docs/roles`, each relative
// to the root. The root holds the files directly. A role an app declares in `roles` must have its own role
// instructions, `<role>.md`. The app instructions, `<app id>.md`, are optional and apply to every
// role of the app, including the one role of an app without declared roles. A session's
// instructions are the app instructions followed by the role's own. Coordination Kit never reads
// them: `role list` reports the paths and `check` reports a declared role without its file.
import { statSync } from "node:fs";
import { join, resolve } from "node:path";

import { splitRoleKey } from "../address.ts";
import type { WorkspaceConfig } from "./config.ts";

type InstructionsConfig = Pick<WorkspaceConfig, "apps" | "instructionsRoot">;

/** The instructions root, relative to the root, of every app that configures none. */
export const DEFAULT_INSTRUCTIONS_ROOT = "docs/roles";

/**
 * The absolute instructions root of an app: its own `instructionsRoot`, else the top-level one,
 * else `docs/roles`.
 */
export function instructionsRoot(root: string, config: InstructionsConfig, app: string): string {
  const own = Object.hasOwn(config.apps, app) ? config.apps[app]!.instructionsRoot : undefined;
  return resolve(root, own ?? config.instructionsRoot ?? DEFAULT_INSTRUCTIONS_ROOT);
}

/** True for a role an app declares in `roles`, which must have its own role instructions. */
export function declaredRole(role: string): boolean {
  return splitRoleKey(role).role !== null;
}

function existing(path: string | null): string | null {
  return path !== null && statSync(path, { throwIfNoEntry: false })?.isFile() === true
    ? path
    : null;
}

/** The absolute path of an app's optional instructions, whether or not they exist. */
export function appInstructionsPath(root: string, config: InstructionsConfig, app: string): string {
  return join(instructionsRoot(root, config, app), `${app}.md`);
}

/** An app's instructions path when the file exists, else null. */
export function appInstructions(
  root: string,
  config: InstructionsConfig,
  app: string,
): string | null {
  return existing(appInstructionsPath(root, config, app));
}

/**
 * The absolute path of a declared role's own instructions, whether or not they exist, or null for
 * an app's implicit role.
 */
export function roleInstructionsPath(
  root: string,
  config: InstructionsConfig,
  role: string,
): string | null {
  const { app, role: name } = splitRoleKey(role);
  return name === null ? null : join(instructionsRoot(root, config, app), `${name}.md`);
}

/** A declared role's own instructions path when the file exists, else null. */
export function roleInstructions(
  root: string,
  config: InstructionsConfig,
  role: string,
): string | null {
  return existing(roleInstructionsPath(root, config, role));
}
