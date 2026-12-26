// Instructions are free Markdown in an instructions root: the directory a project's own
// `instructionsRoot` names, else the top-level `instructionsRoot`, else `docs/roles`, each relative
// to the root. The root holds the files directly. A role a project declares in `roles` must have
// its own role instructions, `<role>.md`. The project instructions, `<project id>.md`, are optional
// and apply to every role of the project, including the one role of a project without declared
// roles. A session's instructions are the project instructions followed by the role's own.
// Startup instructions read them verbatim; `session list` reports their paths and `check` reports
// a declared role without its file.
import { statSync } from "node:fs";
import { join, resolve } from "node:path";

import { splitAddress } from "../address.ts";
import type { WorkspaceConfig } from "./layout.ts";

type InstructionsConfig = Pick<WorkspaceConfig, "projects" | "instructionsRoot">;

/** The instructions root, relative to the root, of every project that configures none. */
const DEFAULT_INSTRUCTIONS_ROOT = "docs/roles";

/**
 * The absolute instructions root of a project: its own `instructionsRoot`, else the top-level one,
 * else `docs/roles`.
 */
function instructionsRoot(root: string, config: InstructionsConfig, project: string): string {
  const own = Object.hasOwn(config.projects, project)
    ? config.projects[project]!.instructionsRoot
    : undefined;
  return resolve(root, own ?? config.instructionsRoot ?? DEFAULT_INSTRUCTIONS_ROOT);
}

/** True for a role a project declares in `roles`, which must have its own role instructions. */
export function namedRole(address: string): boolean {
  return splitAddress(address).role !== null;
}

function existing(path: string | null): string | null {
  return path !== null && statSync(path, { throwIfNoEntry: false })?.isFile() === true
    ? path
    : null;
}

/** The absolute path of a project's optional instructions, whether or not they exist. */
export function projectInstructionsPath(
  root: string,
  config: InstructionsConfig,
  project: string,
): string {
  return join(instructionsRoot(root, config, project), `${project}.md`);
}

/** A project's instructions path when the file exists, else null. */
export function projectInstructions(
  root: string,
  config: InstructionsConfig,
  project: string,
): string | null {
  return existing(projectInstructionsPath(root, config, project));
}

/**
 * The absolute path of a declared role's own instructions, whether or not they exist, or null for
 * a project's implicit role.
 */
export function roleInstructionsPath(
  root: string,
  config: InstructionsConfig,
  address: string,
): string | null {
  const { project, role: name } = splitAddress(address);
  return name === null ? null : join(instructionsRoot(root, config, project), `${name}.md`);
}

/** A declared role's own instructions path when the file exists, else null. */
export function roleInstructions(
  root: string,
  config: InstructionsConfig,
  address: string,
): string | null {
  return existing(roleInstructionsPath(root, config, address));
}
