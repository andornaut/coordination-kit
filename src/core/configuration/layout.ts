// Committed configuration and ignored state paths for a workspace or standalone Git project.
import { lstatSync } from "node:fs";
import { resolve } from "node:path";

import { type GitRunner, systemGit } from "../git.ts";
import { checkEventSource, type EventSource, ROLE_KEY_PATTERN } from "./events.ts";
import { externalPaths } from "./externalPaths.ts";

export { defaultExternalRoot, discoverExternalRoot } from "./externalPaths.ts";

import { readJson } from "../files/durable.ts";
import {
  checkArray,
  checkEnum,
  checkInteger,
  checkMap,
  checkName,
  checkObject,
  checkRelativePath,
  checkTimezone,
  ID_PATTERN,
  isObject,
  Issues,
  type Json,
} from "../validate.ts";
import { checkReviewStages, type ReviewStage } from "./review.ts";
import {
  checkCompactionConfig,
  type CompactionConfig,
  STANDALONE_CONFIG_FILE,
  STANDALONE_STATE_DIR,
  type StandaloneConfig,
  validateStandaloneConfig,
} from "./standalone.ts";

export interface AppEntry {
  /** Runner event source and routing roles. Without it, delivery-kit.json reports apply. */
  readonly events?: EventSource;
  /** Display name used in reports. */
  readonly name: string;
  /** Repository path relative to the workspace. */
  readonly path: string;
  readonly roles: readonly string[];
}

export type GameEntry = AppEntry;

export interface KitEntry {
  readonly path: string;
}

export interface GameCoordinatorConfig {
  readonly schema: 1;
  readonly timezone: string;
  readonly wakeMinutes: readonly number[];
  readonly compaction?: CompactionConfig;
  readonly review?: readonly ReviewStage[];
  readonly apps: Readonly<Record<string, AppEntry>>;
  /** Preserve existing app bus paths when the workspace state moves out of var/. */
  readonly appStateRoot?: "var";
  readonly kits: Readonly<Record<string, KitEntry>>;
  readonly sharedRoles: readonly string[];
}

export type WorkspaceConfig = GameCoordinatorConfig;

export interface Layout {
  /** Absolute workspace root. */
  readonly root: string;
  readonly externalRoot?: string;
  readonly config: WorkspaceConfig;
  readonly mode: "app" | "standalone";
  readonly configFile: string;
  readonly varDir: string;
  readonly registryFile: string;
  readonly registryLock: string;
  readonly routeFile: string;
  readonly handoffsDir: string;
  /** Review and inbox state: snapshots, health history, acknowledgements and retentions. */
  readonly reviewDir: string;
  readonly project?: StandaloneConfig;
}

export interface GameLayout {
  /** The configured event source, when routing roles come from coordination-kit.json. */
  readonly events?: EventSource;
  readonly id: string;
  readonly name: string;
  /** Absolute app repository. */
  readonly repo: string;
  /** The app's committed delivery-kit.json. */
  readonly configFile: string;
  /** The app's runtime state. */
  readonly stateDir: string;
  /** The bus state directory: `events.path` when configured. The runner names its files there. */
  readonly busDir: string;
}

export interface AppLayout extends GameLayout {
  readonly appId: string;
}

export const CONFIG_FILE = "config.json";
export const PROJECT_CONFIG_FILE = "delivery-kit.json";
const DELIVERY_ADAPTER_FILE = "delivery-adapter.json";
export const LEGACY_STATE_DIR = "var";

const WORKSPACE_STATE_FILES = [
  "coordination",
  "coordination-authority.json",
  "registry.json",
  "route.json",
  "work-protocol.json",
] as const;

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
export { type EventSource, ROLE_KEY_PATTERN };

function checkApps(issues: Issues, value: unknown): void {
  if (!checkMap(issues, "/apps", value)) {
    return;
  }
  for (const [id, entry] of Object.entries(value)) {
    const at = `/apps/${id}`;
    if (!ID_PATTERN.test(id)) {
      issues.add(at, `app ID must match ${String(ID_PATTERN)}`);
    }
    const shape = { optional: ["events"], required: ["name", "path", "roles"] };
    if (checkObject(issues, at, shape, entry)) {
      checkEventSource(issues, `${at}/events`, entry.events);
      checkName(issues, `${at}/name`, NAME_PATTERN, entry.name);
      checkRelativePath(issues, `${at}/path`, entry.path);
      if (checkArray(issues, `${at}/roles`, { nonEmpty: true, unique: true }, entry.roles)) {
        entry.roles.forEach((role, index) =>
          checkName(issues, `${at}/roles/${index}`, ROLE_KEY_PATTERN, role),
        );
      }
    }
  }
}

function checkKits(issues: Issues, value: unknown): void {
  if (!checkMap(issues, "/kits", value)) {
    return;
  }
  for (const [id, entry] of Object.entries(value)) {
    const at = `/kits/${id}`;
    if (!ID_PATTERN.test(id)) {
      issues.add(at, `kit ID must match ${String(ID_PATTERN)}`);
    }
    if (checkObject(issues, at, { required: ["path"] }, entry)) {
      checkRelativePath(issues, `${at}/path`, entry.path);
    }
  }
}

export function validateWorkspaceConfig(
  value: unknown,
  configFile = STANDALONE_CONFIG_FILE,
): WorkspaceConfig {
  const issues = new Issues();
  const shape = {
    optional: ["appStateRoot", "compaction", "review"],
    required: ["schema", "timezone", "wakeMinutes", "apps", "kits", "sharedRoles"],
  };
  if (checkObject(issues, "", shape, value)) {
    const config: Json = value;
    checkReviewStages(issues, config.review, false);
    checkCompactionConfig(issues, config.compaction);
    if (config.schema !== 1) {
      issues.add("/schema", "must be 1");
    }
    checkTimezone(issues, "/timezone", config.timezone);
    // An empty list schedules no review.
    if (checkArray(issues, "/wakeMinutes", { unique: true }, config.wakeMinutes)) {
      config.wakeMinutes.forEach((minute, index) =>
        checkInteger(issues, `/wakeMinutes/${index}`, { max: 59, min: 0 }, minute),
      );
    }
    if (config.appStateRoot !== undefined) {
      checkEnum(issues, "/appStateRoot", [LEGACY_STATE_DIR], config.appStateRoot);
    }
    checkApps(issues, config.apps);
    checkKits(issues, config.kits);
    if (checkArray(issues, "/sharedRoles", { unique: true }, config.sharedRoles)) {
      config.sharedRoles.forEach((role, index) =>
        checkName(issues, `/sharedRoles/${index}`, ID_PATTERN, role),
      );
    }
  }
  issues.throwIfAny(configFile);
  return value as WorkspaceConfig;
}

export const validateGameCoordinatorConfig = validateWorkspaceConfig;

function assertNoAlternateWorkspaceState(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || (!stat.isDirectory() && !stat.isSymbolicLink())) {
    return;
  }
  if (
    WORKSPACE_STATE_FILES.some((file) => lstatSync(resolve(path, file), { throwIfNoEntry: false }))
  ) {
    throw new Error(`${path}: conflicting workspace state; finish the layout migration`);
  }
}

export function loadLayout(workspaceRoot: string): Layout {
  const root = resolve(workspaceRoot);
  const configFile = resolve(root, STANDALONE_CONFIG_FILE);
  return readLayout(root, configFile, resolve(root, STANDALONE_STATE_DIR));
}

export function loadExternalLayout(
  sourceRoot: string,
  externalRoot: string,
  git: GitRunner = systemGit(process.env),
): Layout {
  const paths = externalPaths(git, sourceRoot, externalRoot);
  const layout = readLayout(paths.binding.root, paths.configFile, paths.varDir, paths.externalRoot);
  if (layout.project?.integration !== undefined) {
    throw new Error("external installs do not support forge integration");
  }
  return layout;
}

function readLayout(
  root: string,
  configFile: string,
  varDir: string,
  externalRoot?: string,
): Layout {
  const source = readJson(configFile);
  const project =
    externalRoot !== undefined || (isObject(source) && Object.hasOwn(source, "project"))
      ? validateStandaloneConfig(source)
      : undefined;
  const config: WorkspaceConfig =
    project === undefined
      ? validateWorkspaceConfig(source, configFile)
      : {
          apps:
            project.events !== undefined ||
            (externalRoot === undefined &&
              lstatSync(resolve(root, DELIVERY_ADAPTER_FILE), { throwIfNoEntry: false }))
              ? {
                  [project.project.id]: {
                    ...(project.events === undefined ? {} : { events: project.events }),
                    name: project.project.id,
                    path: ".",
                    roles: project.project.roles,
                  },
                }
              : {},
          kits: {},
          schema: 1,
          sharedRoles: project.project.roles,
          timezone: "UTC",
          wakeMinutes: [],
        };
  const mode = project === undefined ? "app" : "standalone";
  if (project === undefined) {
    assertNoAlternateWorkspaceState(resolve(root, LEGACY_STATE_DIR));
  }
  return {
    config,
    configFile,
    ...(externalRoot === undefined ? {} : { externalRoot }),
    handoffsDir: resolve(varDir, "handoffs"),
    mode,
    ...(project === undefined ? {} : { project }),
    registryFile: resolve(varDir, "registry.json"),
    registryLock: resolve(varDir, "registry.lock"),
    reviewDir: resolve(varDir, "reviews"),
    root,
    routeFile: resolve(varDir, "route.json"),
    varDir,
  };
}

export class UnknownApp extends Error {
  readonly appId: string;

  constructor(appId: string) {
    super(`unknown app: ${appId}`);
    this.name = "UnknownApp";
    this.appId = appId;
  }
}

export class UnknownGame extends Error {
  readonly game: string;

  constructor(game: string) {
    super(`unknown game: ${game}`);
    this.name = "UnknownGame";
    this.game = game;
  }
}

function appStateRoot(root: string, varDir: string, config: WorkspaceConfig): string {
  return config.appStateRoot === undefined ? varDir : resolve(root, config.appStateRoot);
}

function layoutForEntry(layout: Layout, appId: string, entry: AppEntry): GameLayout {
  const repo = resolve(layout.root, entry.path);
  const stateDir = resolve(appStateRoot(layout.root, layout.varDir, layout.config), "apps", appId);
  const busDir = resolve(stateDir, "bus");
  return {
    busDir: entry.events === undefined ? busDir : resolve(layout.root, entry.events.path),
    ...(entry.events === undefined ? {} : { events: entry.events }),
    configFile: resolve(repo, PROJECT_CONFIG_FILE),
    id: appId,
    name: entry.name,
    repo,
    stateDir,
  };
}

export function appLayout(layout: Layout, appId: string): AppLayout {
  if (!Object.hasOwn(layout.config.apps, appId)) {
    throw new UnknownApp(appId);
  }
  return { ...layoutForEntry(layout, appId, layout.config.apps[appId]!), appId };
}

/** Resolve the exact review scope without adding a runner app to a standalone project. */
export function reviewScope(layout: Layout, id: string): GameLayout {
  if (layout.project?.project.id !== id) {
    return appLayout(layout, id);
  }
  const stateDir = resolve(layout.varDir, "reviews", id);
  return {
    busDir: stateDir,
    ...(layout.project.events === undefined ? {} : { events: layout.project.events }),
    configFile: layout.configFile,
    id,
    name: id,
    repo: layout.root,
    stateDir,
  };
}

export function gameLayout(layout: Layout, game: string): GameLayout {
  if (!Object.hasOwn(layout.config.apps, game)) {
    throw new UnknownGame(game);
  }
  return layoutForEntry(layout, game, layout.config.apps[game]!);
}

/** Exact registry role keys for a configured app. */
export function appRoleKeys(config: GameCoordinatorConfig, app: string): readonly string[] {
  return Object.hasOwn(config.apps, app) ? config.apps[app]!.roles : [];
}

/** Every valid registry role key in one workspace. */
export function roleKeys(config: GameCoordinatorConfig): string[] {
  const keys = Object.keys(config.apps).flatMap((id) => appRoleKeys(config, id));
  return [...new Set([...keys, ...config.sharedRoles])];
}
