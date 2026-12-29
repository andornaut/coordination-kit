// The configuration and ignored state paths of a Coordination Kit root. A single-project root and a
// workspace of many projects share one layout.
import { lstatSync } from "node:fs";
import { basename, dirname, normalize, resolve } from "node:path";

import { outdatedCommand } from "../cli/installed.ts";
import { JsonFileError, JsonSyntaxError, readJson } from "../files/durable.ts";
import { INVALID_JSON, ValidationError } from "../validate.ts";
import {
  CONFIG_FILE_NAME,
  STATE_DIR_NAME,
  validateConfig,
  type WorkspaceConfig,
} from "./config.ts";

export {
  CONFIG_FILE_NAME,
  DEFAULT_SUMMARY_LIMITS,
  MAX_SHORT_LENGTH,
  projectAddresses,
  type ProjectEntry,
  projectOfAddress,
  roleAddresses,
  STATE_DIR_NAME,
  type SummaryLimits,
  validateConfig,
  type WorkspaceConfig,
} from "./config.ts";

export interface Layout {
  /** Absolute root: the directory holding coordination-kit.json. */
  readonly root: string;
  readonly config: WorkspaceConfig;
  readonly configFile: string;
  readonly varDir: string;
  readonly registryFile: string;
  readonly registryLock: string;
}

/** A configuration file that does not parse or validate; `issues` names each problem. */
export class ConfigInvalid extends ValidationError {
  constructor(_path: string, issues: readonly string[]) {
    super(CONFIG_FILE_NAME, issues);
    this.name = "ConfigInvalid";
  }
}

/**
 * The validated configuration in `configFile`, else ConfigInvalid. A read failure is a
 * JsonFileError.
 */
export function readConfig(configFile: string): WorkspaceConfig {
  let value: unknown;
  try {
    value = readJson(configFile);
  } catch (error) {
    if (error instanceof JsonSyntaxError) {
      throw new ConfigInvalid(configFile, INVALID_JSON);
    }
    if (error instanceof JsonFileError) {
      // Preserve the read error and its path, but print the fixed configuration label.
      error.message = `${CONFIG_FILE_NAME}${error.message.slice(error.path.length)}`;
    }
    throw error;
  }
  try {
    return validateConfig(value, configFile);
  } catch (error) {
    throw error instanceof ValidationError
      ? new ConfigInvalid(configFile, [...error.issues, ...outdatedCommand(dirname(configFile))])
      : error;
  }
}

/** A root without its configuration file: not a Coordination Kit root. */
export class ConfigMissing extends JsonFileError {
  constructor(path: string) {
    super(path, "cannot read (ENOENT)");
    this.message = `${CONFIG_FILE_NAME}: cannot read (ENOENT)`;
    this.name = "ConfigMissing";
  }
}

/** The paths of a layout, whether or not they exist. */
export type LayoutPaths = Omit<Layout, "config">;

export function layoutPaths(workspaceRoot: string): LayoutPaths {
  const root = resolve(workspaceRoot);
  const varDir = resolve(root, STATE_DIR_NAME);
  return {
    configFile: resolve(root, CONFIG_FILE_NAME),
    registryFile: resolve(varDir, "registry.json"),
    registryLock: resolve(varDir, "registry.lock"),
    root,
    varDir,
  };
}

export function loadLayout(workspaceRoot: string): Layout {
  const paths = layoutPaths(workspaceRoot);
  if (lstatSync(paths.configFile, { throwIfNoEntry: false }) === undefined) {
    throw new ConfigMissing(paths.configFile);
  }
  return { ...paths, config: readConfig(paths.configFile) };
}

/**
 * Whether a relative project path such as `.`, `./` or `project/..` normalizes to the root itself.
 */
function atRoot(path: string): boolean {
  return normalize(path).replace(/\/+$/u, "") === ".";
}

/**
 * The project whose sessions administer the workspace: the configured `coordinator`, else the one
 * whose path resolves to the root, such as `.` or `./`. Null when none or several do.
 */
export function coordinatorProject(layout: {
  readonly config: Pick<WorkspaceConfig, "coordinator" | "projects">;
}): string | null {
  if (layout.config.coordinator !== undefined) {
    return layout.config.coordinator;
  }
  const projects = Object.entries(layout.config.projects).filter(([, project]) =>
    atRoot(project.path),
  );
  return projects.length === 1 ? projects[0]![0] : null;
}

/** The project at the root, whichever project administers the workspace. */
export const rootProject = (projects: WorkspaceConfig["projects"]): string | undefined =>
  Object.keys(projects).find((id) => atRoot(projects[id]!.path));

/**
 * The name of the workspace at `root` in text, in tmux and in Pi Roam: the ID of the project there, else
 * the name of the folder, with a hyphen for each character that a tmux session name cannot have.
 */
export function workspaceName(root: string, projects: WorkspaceConfig["projects"]): string {
  const folder = basename(root).replaceAll(/[^A-Za-z0-9_-]/g, "-");
  return rootProject(projects) ?? (/^[A-Za-z0-9]/.test(folder) ? folder : "workspace");
}

/** The name of the workspace at `root`, by its folder when its configuration cannot be read. */
export function workspaceNameAt(root: string): string {
  let projects = {};
  try {
    ({ projects } = readConfig(resolve(root, CONFIG_FILE_NAME)));
  } catch {
    // The command itself reports the configuration.
  }
  return workspaceName(root, projects);
}

/** The project of a single-project root: the only configured project, at the root. */
export function singleProject(layout: {
  readonly config: Pick<WorkspaceConfig, "projects">;
}): string | null {
  const projects = Object.entries(layout.config.projects);
  return projects.length === 1 && atRoot(projects[0]![1].path) ? projects[0]![0] : null;
}

/** A single-project root's configuration with its project and addresses. */
export interface SingleProjectSettings extends WorkspaceConfig {
  readonly project: { readonly id: string; readonly roles: readonly string[] };
}

/** The settings of a single-project root, or undefined for a workspace of several projects. */
export function singleProjectSettings(
  layout: Pick<Layout, "config">,
): SingleProjectSettings | undefined {
  const id = singleProject(layout);
  return id === null
    ? undefined
    : { ...layout.config, project: { id, roles: layout.config.projects[id]!.roles } };
}
