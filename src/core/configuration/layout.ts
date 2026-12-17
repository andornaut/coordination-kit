// The configuration and ignored state paths of a Coordination Kit root. A single project and a
// workspace of many apps share one layout.
import { lstatSync } from "node:fs";
import { resolve } from "node:path";

import { JsonFileError, JsonSyntaxError, readJson } from "../files/durable.ts";
import { type GitRunner, systemGit } from "../git.ts";
import { INVALID_JSON, ValidationError } from "../validate.ts";
import {
  type AppEntry,
  CONFIG_FILE_NAME,
  LEGACY_STATE_DIR,
  STATE_DIR_NAME,
  validateConfig,
  type WorkspaceConfig,
} from "./config.ts";
import { externalPaths } from "./externalPaths.ts";

export {
  type AppEntry,
  appOfRole,
  appRoleKeys,
  CONFIG_FILE_NAME,
  currentName,
  LEGACY_STATE_DIR,
  roleKeys,
  STATE_DIR_NAME,
  validateConfig,
  type WorkspaceConfig,
} from "./config.ts";
export { defaultExternalRoot, discoverExternalRoot } from "./externalPaths.ts";

export interface Layout {
  /** Absolute root: the directory holding coordination-kit.json. */
  readonly root: string;
  /** The state directory of an install outside the checkout. */
  readonly externalRoot?: string;
  readonly config: WorkspaceConfig;
  readonly configFile: string;
  readonly varDir: string;
  readonly registryFile: string;
  readonly registryLock: string;
  readonly handoffsDir: string;
}

/** An app's directories. */
export interface AppLayout {
  readonly appId: string;
  readonly name: string;
  /** Absolute app directory. */
  readonly repo: string;
  /** The app's runtime state. */
  readonly stateDir: string;
  /** Delivery Kit's runner state directory. The runner names its files there. */
  readonly busDir: string;
}

const WORKSPACE_STATE_FILES = [
  "coordination",
  "coordination-authority.json",
  "registry.json",
  "work-protocol.json",
] as const;

/** Coordination state left in `var/` by an unfinished layout migration. */
export class WorkspaceStateConflict extends Error {
  constructor(path: string) {
    super(`${path}: conflicting workspace state; finish the layout migration`);
    this.name = "WorkspaceStateConflict";
  }
}

/** Refuse coordination state left in `var/` by an unfinished layout migration. */
export function assertNoAlternateWorkspaceState(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || (!stat.isDirectory() && !stat.isSymbolicLink())) {
    return;
  }
  if (
    WORKSPACE_STATE_FILES.some((file) => lstatSync(resolve(path, file), { throwIfNoEntry: false }))
  ) {
    throw new WorkspaceStateConflict(path);
  }
}

export function loadLayout(workspaceRoot: string): Layout {
  const root = resolve(workspaceRoot);
  assertNoAlternateWorkspaceState(resolve(root, LEGACY_STATE_DIR));
  return readLayout(root, resolve(root, CONFIG_FILE_NAME), resolve(root, STATE_DIR_NAME));
}

export function loadExternalLayout(
  sourceRoot: string,
  externalRoot: string,
  git: GitRunner = systemGit(process.env),
): Layout {
  const paths = externalPaths(git, sourceRoot, externalRoot);
  const layout = readLayout(paths.binding.root, paths.configFile, paths.varDir, paths.externalRoot);
  if (layout.config.integration !== undefined) {
    throw new Error("external installs do not support forge integration");
  }
  return layout;
}

/** A configuration file that does not parse or validate; `issues` names each problem. */
export class ConfigInvalid extends ValidationError {
  constructor(path: string, issues: readonly string[]) {
    super(path, issues);
    this.name = "ConfigInvalid";
  }
}

/** The validated configuration in `configFile`, else ConfigInvalid. A read failure is a JsonFileError. */
export function readConfig(configFile: string): WorkspaceConfig {
  let value: unknown;
  try {
    value = readJson(configFile);
  } catch (error) {
    throw error instanceof JsonSyntaxError ? new ConfigInvalid(configFile, INVALID_JSON) : error;
  }
  try {
    return validateConfig(value, configFile);
  } catch (error) {
    throw error instanceof ValidationError ? new ConfigInvalid(configFile, error.issues) : error;
  }
}

/** A root without its configuration file: not a Coordination Kit root. */
export class ConfigMissing extends JsonFileError {
  constructor(path: string) {
    super(path, "cannot read (ENOENT)");
    this.name = "ConfigMissing";
  }
}

function readLayout(
  root: string,
  configFile: string,
  varDir: string,
  externalRoot?: string,
): Layout {
  if (lstatSync(configFile, { throwIfNoEntry: false }) === undefined) {
    throw new ConfigMissing(configFile);
  }
  return {
    config: readConfig(configFile),
    configFile,
    ...(externalRoot === undefined ? {} : { externalRoot }),
    handoffsDir: resolve(varDir, "handoffs"),
    registryFile: resolve(varDir, "registry.json"),
    registryLock: resolve(varDir, "registry.lock"),
    root,
    varDir,
  };
}

/** The app at the root (`"."`), or null when none or several are there. */
export function rootApp(layout: Pick<Layout, "config">): string | null {
  const apps = Object.entries(layout.config.apps).filter(([, app]) => app.path === ".");
  return apps.length === 1 ? apps[0]![0] : null;
}

/** The app of a single project: the only configured app, at the root. */
export function projectApp(layout: Pick<Layout, "config">): string | null {
  const apps = Object.entries(layout.config.apps);
  return apps.length === 1 && apps[0]![1].path === "." ? apps[0]![0] : null;
}

/** A single project's configuration with its app and role keys. */
export interface ProjectSettings extends WorkspaceConfig {
  readonly project: { readonly id: string; readonly roles: readonly string[] };
}

/** The settings of a single project, or undefined for a workspace of several apps. */
export function projectSettings(layout: Pick<Layout, "config">): ProjectSettings | undefined {
  const id = projectApp(layout);
  return id === null
    ? undefined
    : { ...layout.config, project: { id, roles: layout.config.apps[id]!.roles } };
}

export class UnknownApp extends Error {
  readonly appId: string;

  constructor(appId: string) {
    super(`unknown app: ${appId}`);
    this.name = "UnknownApp";
    this.appId = appId;
  }
}

function appStateRoot(layout: Layout): string {
  return layout.config.appStateRoot === undefined
    ? layout.varDir
    : resolve(layout.root, layout.config.appStateRoot);
}

export function appLayout(layout: Layout, appId: string): AppLayout {
  if (!Object.hasOwn(layout.config.apps, appId)) {
    throw new UnknownApp(appId);
  }
  const entry: AppEntry = layout.config.apps[appId]!;
  const stateDir = resolve(appStateRoot(layout), "apps", appId);
  return {
    appId,
    busDir: resolve(stateDir, "bus"),
    name: entry.name,
    repo: resolve(layout.root, entry.path),
    stateDir,
  };
}
