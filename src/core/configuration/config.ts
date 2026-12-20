// The one committed configuration, coordination-kit.json schema 2: apps and their roles, review
// policy, and the project's Git and forge settings. A project
// with one app at `.` and a workspace of many apps use the same file.
import { type AppRoles, RESERVED_ROLES, slugProblem } from "../address.ts";
import {
  checkArray,
  checkBoolean,
  checkMap,
  checkName,
  checkObject,
  checkRelativePath,
  Issues,
  type Json,
} from "../validate.ts";
import { checkReviewStages, type ReviewStage, reviewStages } from "./review.ts";

export const CONFIG_FILE_NAME = "coordination-kit.json";
export const STATE_DIR_NAME = ".coordination-kit";

/** A configured app with its roles as stored role keys. */
export interface AppEntry extends AppRoles {
  /** Display name of at most 32 characters, defaulting to the app ID when it fits. */
  readonly name: string;
  /** Short name for other tools' labels, a slug of at most eight characters. */
  readonly short: string;
  /** The app's directory relative to the configuration root, inside some Git checkout. */
  readonly path: string;
  /**
   * The directory, relative to the root, holding the app's instructions; overrides the top-level
   * one.
   */
  readonly instructionsRoot?: string;
  /** Whether `work sync` may share the app's work on its journal branch; default false. */
  readonly workSync: boolean;
}

export interface WorkspaceConfig {
  readonly schema: 2;
  readonly apps: Readonly<Record<string, AppEntry>>;
  /** The directory, relative to the root, holding instructions for each app without its own. */
  readonly instructionsRoot?: string;
  /** Deprecated keys the file still has, each still accepted; omitted when none. */
  readonly deprecated?: readonly DeprecatedKey[];
  /** Review stages: at most one AI review. */
  readonly review?: readonly ReviewStage[];
}

/** A deprecated key of the configuration file: its JSON pointer and the change that replaces it. */
export interface DeprecatedKey {
  readonly pointer: string;
  readonly message: string;
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;
const MAX_NAME_LENGTH = 32;
const MAX_SHORT_LENGTH = 8;

/** Keys Coordination Kit still accepts, with the change that replaces each. */
const DEPRECATED: Readonly<Record<string, string>> = {};

function checkSlug(issues: Issues, at: string, what: string, value: unknown): value is string {
  if (typeof value !== "string") {
    return issues.add(at, "must be a string");
  }
  const problem = slugProblem(value);
  return problem === null || issues.add(at, `${what} ${JSON.stringify(value)} ${problem}`);
}

/** Validate one app and return it with stored role keys, or undefined when invalid. */
function checkApp(issues: Issues, id: string, value: unknown): AppEntry | undefined {
  const at = `/apps/${id}`;
  const before = issues.list.length;
  checkSlug(issues, at, "app ID", id);
  const shape = {
    optional: ["instructionsRoot", "name", "short", "roles", "defaultRole", "workSync"],
    required: ["path"],
  };
  if (!checkObject(issues, at, shape, value)) {
    return undefined;
  }
  if (value.name === undefined && id.length > MAX_NAME_LENGTH) {
    issues.add(`${at}/name`, `is required: app ID exceeds ${MAX_NAME_LENGTH} characters`);
  } else if (typeof value.name === "string" && value.name.length > MAX_NAME_LENGTH) {
    issues.add(`${at}/name`, `must be at most ${MAX_NAME_LENGTH} characters`);
  } else if (value.name !== undefined) {
    checkName(issues, `${at}/name`, NAME_PATTERN, value.name);
  }
  if (value.short === undefined && id.length > MAX_SHORT_LENGTH) {
    issues.add(`${at}/short`, `is required: app ID exceeds ${MAX_SHORT_LENGTH} characters`);
  } else if (typeof value.short === "string" && value.short.length > MAX_SHORT_LENGTH) {
    issues.add(`${at}/short`, `must be at most ${MAX_SHORT_LENGTH} characters`);
  } else if (value.short !== undefined) {
    checkSlug(issues, `${at}/short`, "short name", value.short);
  }
  checkRelativePath(issues, `${at}/path`, value.path);
  if (value.workSync !== undefined) {
    checkBoolean(issues, `${at}/workSync`, value.workSync);
  }
  if (value.instructionsRoot !== undefined) {
    checkRelativePath(issues, `${at}/instructionsRoot`, value.instructionsRoot);
  }
  let roles: string[] = [id];
  let defaultRole = id;
  if (value.roles === undefined) {
    if (value.defaultRole !== undefined) {
      issues.add(`${at}/defaultRole`, "needs roles; a single-role app's default is its only role");
    }
  } else if (checkArray(issues, `${at}/roles`, { unique: true }, value.roles)) {
    if (value.roles.length < 2) {
      issues.add(`${at}/roles`, "must list at least two roles; omit it for a single-role app");
    }
    value.roles.forEach((role, index) => {
      checkSlug(issues, `${at}/roles/${index}`, "role", role);
    });
    roles = value.roles.map((role) => `${id}/${String(role)}`);
    if (value.defaultRole === undefined) {
      issues.add(
        `${at}/defaultRole`,
        "is required with roles: name the role msg send and role join use for APP",
      );
    } else if (
      checkSlug(issues, `${at}/defaultRole`, "role", value.defaultRole) &&
      !value.roles.includes(value.defaultRole)
    ) {
      issues.add(`${at}/defaultRole`, `must be one of the roles of ${id}`);
    }
    defaultRole = `${id}/${String(value.defaultRole)}`;
  }
  for (const key of roles) {
    if (RESERVED_ROLES.includes(key)) {
      issues.add(at, `${key} is reserved for Coordination Kit`);
    }
  }
  if (issues.list.length > before) {
    return undefined;
  }
  return {
    ...(value.instructionsRoot === undefined
      ? {}
      : { instructionsRoot: value.instructionsRoot as string }),
    defaultRole,
    name: (value.name as string | undefined) ?? id,
    path: value.path as string,
    roles,
    short: (value.short as string | undefined) ?? id,
    workSync: value.workSync === true,
  };
}

/** Each short name is unique and names no other app. */
function checkShorts(issues: Issues, apps: Readonly<Record<string, AppEntry>>): void {
  const owners = new Map<string, string>();
  for (const [id, app] of Object.entries(apps)) {
    const other = owners.get(app.short);
    if (other !== undefined) {
      issues.add(
        `/apps/${id}/short`,
        `${JSON.stringify(app.short)} is also the short name of ${other}`,
      );
    } else if (app.short !== id && Object.hasOwn(apps, app.short)) {
      issues.add(`/apps/${id}/short`, `${JSON.stringify(app.short)} is the ID of another app`);
    }
    owners.set(app.short, id);
  }
}

/**
 * Validate coordination-kit.json and return it with each app's roles as stored role keys and the
 * deprecated keys it has. Every problem is reported with its JSON pointer.
 */
export function validateConfig(value: unknown, configFile = CONFIG_FILE_NAME): WorkspaceConfig {
  const issues = new Issues();
  const shape = {
    optional: ["instructionsRoot", "review", ...Object.keys(DEPRECATED)],
    required: ["schema", "apps"],
  };
  const apps: Record<string, AppEntry> = {};
  if (checkObject(issues, "", shape, value)) {
    const config: Json = value;
    if (config.schema !== 2) {
      issues.add("/schema", "must be 2");
    }
    if (checkMap(issues, "/apps", config.apps)) {
      if (Object.keys(config.apps).length === 0) {
        issues.add("/apps", "must configure at least one app");
      }
      for (const [id, entry] of Object.entries(config.apps)) {
        const app = checkApp(issues, id, entry);
        if (app !== undefined) {
          apps[id] = app;
        }
      }
    }
    checkShorts(issues, apps);
    if (config.instructionsRoot !== undefined) {
      checkRelativePath(issues, "/instructionsRoot", config.instructionsRoot);
    }
    checkReviewStages(issues, config.review);
  }
  issues.throwIfAny(configFile);
  const config = value as Json;
  const deprecated = [
    ...Object.entries(DEPRECATED)
      .filter(([key]) => Object.hasOwn(config, key))
      .map(([key, message]) => ({ message, pointer: `/${key}` })),
  ];
  return {
    apps,
    ...(deprecated.length === 0 ? {} : { deprecated }),
    ...(config.instructionsRoot === undefined
      ? {}
      : { instructionsRoot: config.instructionsRoot as string }),
    ...(config.review === undefined
      ? {}
      : { review: reviewStages(config.review as Record<string, unknown>[]) }),
    schema: 2,
  };
}

/** Every configured role key. */
export function roleKeys(config: Pick<WorkspaceConfig, "apps">): string[] {
  return Object.values(config.apps).flatMap((app) => app.roles);
}

/** The roles of a configured app, or none. */
export function appRoleKeys(config: Pick<WorkspaceConfig, "apps">, app: string): readonly string[] {
  return Object.hasOwn(config.apps, app) ? config.apps[app]!.roles : [];
}

/** The app a stored role key belongs to. */
export function appOfRole(config: Pick<WorkspaceConfig, "apps">, role: string): string | null {
  const app = role.split("/")[0]!;
  return Object.hasOwn(config.apps, app) && config.apps[app]!.roles.includes(role) ? app : null;
}
