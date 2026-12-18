// The configuration and ignored state paths of a Coordination Kit root. A single project and a
// workspace of many apps share one layout.
import { lstatSync } from "node:fs";
import { normalize, resolve } from "node:path";

import { JsonFileError, JsonSyntaxError, readJson } from "../files/durable.ts";
import { INVALID_JSON, ValidationError } from "../validate.ts";
import {
  type AppEntry,
  CONFIG_FILE_NAME,
  LEGACY_STATE_DIR,
  STATE_DIR_NAME,
  validateConfig,
  type WorkspaceConfig,
} from "./config.ts";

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

export interface Layout {
  /** Absolute root: the directory holding coordination-kit.json. */
  readonly root: string;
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

function readLayout(root: string, configFile: string, varDir: string): Layout {
  if (lstatSync(configFile, { throwIfNoEntry: false }) === undefined) {
    throw new ConfigMissing(configFile);
  }
  return {
    config: readConfig(configFile),
    configFile,
    handoffsDir: resolve(varDir, "handoffs"),
    registryFile: resolve(varDir, "registry.json"),
    registryLock: resolve(varDir, "registry.lock"),
    root,
    varDir,
  };
}

/** Whether a relative app path such as `.`, `./` or `app/..` normalizes to the root itself. */
function atRoot(path: string): boolean {
  return normalize(path).replace(/\/+$/u, "") === ".";
}

/** The app whose path resolves to the root, such as `.` or `./`, or null when none or several do. */
export function rootApp(layout: Pick<Layout, "config">): string | null {
  const apps = Object.entries(layout.config.apps).filter(([, app]) => atRoot(app.path));
  return apps.length === 1 ? apps[0]![0] : null;
}

/** The app of a single project: the only configured app, at the root. */
export function projectApp(layout: Pick<Layout, "config">): string | null {
  const apps = Object.entries(layout.config.apps);
  return apps.length === 1 && atRoot(apps[0]![1].path) ? apps[0]![0] : null;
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

export function appLayout(layout: Layout, appId: string): AppLayout {
  if (!Object.hasOwn(layout.config.apps, appId)) {
    throw new UnknownApp(appId);
  }
  const entry: AppEntry = layout.config.apps[appId]!;
  return { appId, name: entry.name, repo: resolve(layout.root, entry.path) };
}
