// Instructions are free Markdown in an instructions root: the directory an app's own
// `instructionsRoot` names, else the top-level `instructionsRoot`, else `docs/crews`, each relative
// to the root. The root holds the files directly. A crew an app declares in `crews` must have its own crew
// instructions, `<crew>.md`. The app instructions, `<app id>.md`, are optional and apply to every
// crew of the app, including the one crew of an app without declared crews. A session's
// instructions are the app instructions followed by the crew's own. Coordination Kit never reads
// them: `crew list` reports the paths and `check` reports a declared crew without its file.
import { statSync } from "node:fs";
import { join, resolve } from "node:path";

import { splitCrewKey } from "../address.ts";
import type { WorkspaceConfig } from "./config.ts";

type InstructionsConfig = Pick<WorkspaceConfig, "apps" | "instructionsRoot">;

/** The instructions root, relative to the root, of every app that configures none. */
export const DEFAULT_INSTRUCTIONS_ROOT = "docs/crews";

/**
 * The absolute instructions root of an app: its own `instructionsRoot`, else the top-level one,
 * else `docs/crews`.
 */
export function instructionsRoot(root: string, config: InstructionsConfig, app: string): string {
  const own = Object.hasOwn(config.apps, app) ? config.apps[app]!.instructionsRoot : undefined;
  return resolve(root, own ?? config.instructionsRoot ?? DEFAULT_INSTRUCTIONS_ROOT);
}

/** True for a crew an app declares in `crews`, which must have its own crew instructions. */
export function declaredCrew(crew: string): boolean {
  return splitCrewKey(crew).crew !== null;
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
 * The absolute path of a declared crew's own instructions, whether or not they exist, or null for
 * an app's implicit crew.
 */
export function crewInstructionsPath(
  root: string,
  config: InstructionsConfig,
  crew: string,
): string | null {
  const { app, crew: name } = splitCrewKey(crew);
  return name === null ? null : join(instructionsRoot(root, config, app), `${name}.md`);
}

/** A declared crew's own instructions path when the file exists, else null. */
export function crewInstructions(
  root: string,
  config: InstructionsConfig,
  crew: string,
): string | null {
  return existing(crewInstructionsPath(root, config, crew));
}
