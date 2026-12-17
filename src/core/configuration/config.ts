// The one committed configuration, coordination-kit.json schema 2: apps and their roles, the
// coordinator, review policy, and the project's Git and forge settings. A project
// with one app at `.` and a workspace of many apps use the same file.
import {
  AddressError,
  type AppRoles,
  RESERVED_ROLES,
  resolveAddress,
  slugProblem,
} from "../address.ts";
import {
  checkArray,
  checkEnum,
  checkMap,
  checkName,
  checkObject,
  checkRelativePath,
  checkString,
  isObject,
  Issues,
  type Json,
} from "../validate.ts";
import { checkReviewStages, type ReviewStage } from "./review.ts";

export const CONFIG_FILE_NAME = "coordination-kit.json";
export const STATE_DIR_NAME = ".coordination-kit";
export const PROJECT_PROVIDERS = ["github", "gitlab"] as const;
const GITHUB_MERGE_METHODS = ["merge", "squash", "rebase"] as const;
export const LEGACY_STATE_DIR = "var";

export interface Integration {
  readonly provider: (typeof PROJECT_PROVIDERS)[number];
  readonly repository: string;
  readonly requiredChecks?: readonly string[];
  readonly hostname?: string;
  readonly mergeMethod?: (typeof GITHUB_MERGE_METHODS)[number];
}

/** A configured app with its roles as stored role keys. */
export interface AppEntry extends AppRoles {
  /** Display name, defaulting to the app ID. */
  readonly name: string;
  /** The app's directory relative to the configuration root, inside some Git checkout. */
  readonly path: string;
}

export interface WorkspaceConfig {
  readonly schema: 2;
  readonly apps: Readonly<Record<string, AppEntry>>;
  /** The role key that receives the store's reports, such as repeated wake failures. */
  readonly coordinator?: string;
  readonly review?: readonly ReviewStage[];
  /** Preserve existing app runtime state paths under `var/`. */
  readonly appStateRoot?: typeof LEGACY_STATE_DIR;
  readonly defaultBranch?: string;
  readonly remote?: string;
  readonly integration?: Integration;
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const GIT_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FORGE_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
const HOSTNAME =
  /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const CHECK_NAME = /^[^\p{C}]{1,128}$/u;

/** Keys earlier schemas used, with the change that replaces each. */
const REPLACED: Readonly<Record<string, string>> = {
  compaction: "remove it; store history prune shrinks the store",
  kits: "list each kit as an app with its path",
  project: "list the project as an app with path . (and its roles, if several)",
  sharedRoles: "list each shared role as a single-role app",
  timezone: "remove it; scheduled reviews were removed",
  wakeMinutes: "remove it; scheduled reviews were removed",
};

function safeSegment(segment: string, pattern: RegExp): boolean {
  return (
    pattern.test(segment) &&
    !segment.includes("..") &&
    !segment.endsWith(".") &&
    !segment.endsWith(".lock")
  );
}

function checkSlug(issues: Issues, at: string, what: string, value: unknown): value is string {
  if (typeof value !== "string") {
    return issues.add(at, "must be a string");
  }
  const problem = slugProblem(value);
  return problem === null || issues.add(at, `${what} ${JSON.stringify(value)} ${problem}`);
}

function checkIntegration(issues: Issues, value: unknown): void {
  const at = "/integration";
  const shape = {
    optional: ["requiredChecks", "hostname", "mergeMethod"],
    required: ["provider", "repository"],
  };
  if (!checkObject(issues, at, shape, value)) {
    return;
  }
  checkEnum(issues, `${at}/provider`, PROJECT_PROVIDERS, value.provider);
  if (checkString(issues, `${at}/repository`, null, value.repository)) {
    const parts = value.repository.split("/");
    if (
      parts.length < 2 ||
      (value.provider === "github" && parts.length !== 2) ||
      !parts.every((part) => safeSegment(part, FORGE_SEGMENT))
    ) {
      issues.add(`${at}/repository`, "must be a repository owner and path for the provider");
    }
  }
  if (
    value.requiredChecks !== undefined &&
    checkArray(issues, `${at}/requiredChecks`, { unique: true }, value.requiredChecks)
  ) {
    value.requiredChecks.forEach((name, index) => {
      const path = `${at}/requiredChecks/${index}`;
      if (checkString(issues, path, CHECK_NAME, name) && name.trim() !== name) {
        issues.add(path, "must not have leading or trailing whitespace");
      }
    });
  }
  if (value.hostname !== undefined) {
    if (value.provider !== "gitlab") {
      issues.add(`${at}/hostname`, "is only supported for GitLab");
    } else {
      checkString(issues, `${at}/hostname`, HOSTNAME, value.hostname);
    }
  }
  if (value.mergeMethod !== undefined) {
    if (value.provider !== "github") {
      issues.add(`${at}/mergeMethod`, "is only supported for GitHub");
    } else {
      checkEnum(issues, `${at}/mergeMethod`, GITHUB_MERGE_METHODS, value.mergeMethod);
    }
  }
}

/** Validate one app and return it with stored role keys, or undefined when invalid. */
function checkApp(issues: Issues, id: string, value: unknown): AppEntry | undefined {
  const at = `/apps/${id}`;
  const before = issues.list.length;
  checkSlug(issues, at, "app ID", id);
  const shape = { optional: ["name", "roles", "defaultRole"], required: ["path"] };
  if (!checkObject(issues, at, shape, value)) {
    return undefined;
  }
  if (value.name !== undefined) {
    checkName(issues, `${at}/name`, NAME_PATTERN, value.name);
  }
  checkRelativePath(issues, `${at}/path`, value.path);
  let roles: string[] = [id];
  let defaultRole: string | null = id;
  if (value.roles === undefined) {
    if (value.defaultRole !== undefined) {
      issues.add(`${at}/defaultRole`, "needs roles; a single-role app has only its default role");
    }
  } else if (checkArray(issues, `${at}/roles`, { unique: true }, value.roles)) {
    if (value.roles.length < 2) {
      issues.add(`${at}/roles`, "must list at least two roles; omit it for a single-role app");
    }
    value.roles.forEach((role, index) => checkSlug(issues, `${at}/roles/${index}`, "role", role));
    roles = value.roles.map((role) => `${id}/${String(role)}`);
    defaultRole = null;
    if (value.defaultRole !== undefined) {
      if (
        checkSlug(issues, `${at}/defaultRole`, "role", value.defaultRole) &&
        !value.roles.includes(value.defaultRole)
      ) {
        issues.add(`${at}/defaultRole`, `must be one of the roles of ${id}`);
      }
      defaultRole = `${id}/${String(value.defaultRole)}`;
    }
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
    defaultRole,
    name: (value.name as string | undefined) ?? id,
    path: value.path as string,
    roles,
  };
}

/**
 * Validate coordination-kit.json and return it with each app's roles as stored role keys and the
 * coordinator resolved to its role key. Every problem is reported with its JSON pointer.
 */
export function validateConfig(value: unknown, configFile = CONFIG_FILE_NAME): WorkspaceConfig {
  const issues = new Issues();
  if (isObject(value)) {
    for (const [key, change] of Object.entries(REPLACED)) {
      if (Object.hasOwn(value, key)) {
        issues.add(`/${key}`, `was removed in Coordination Kit 20: ${change}`);
      }
    }
  }
  const shape = {
    optional: [
      "appStateRoot",
      "coordinator",
      "defaultBranch",
      "integration",
      "remote",
      "review",
      ...Object.keys(REPLACED),
    ],
    required: ["schema", "apps"],
  };
  const apps: Record<string, AppEntry> = {};
  let coordinator: string | undefined;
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
    checkReviewStages(issues, config.review, true);
    if (
      Array.isArray(config.review) &&
      config.review.some((stage) => isObject(stage) && stage.type === "pr") &&
      config.integration === undefined
    ) {
      issues.add("/integration", "is required for PR review");
    }
    if (config.appStateRoot !== undefined) {
      checkEnum(issues, "/appStateRoot", [LEGACY_STATE_DIR], config.appStateRoot);
    }
    if (
      config.defaultBranch !== undefined &&
      checkString(issues, "/defaultBranch", null, config.defaultBranch) &&
      (config.defaultBranch === "coordination-kit-work" ||
        !config.defaultBranch.split("/").every((part) => safeSegment(part, GIT_SEGMENT)))
    ) {
      issues.add("/defaultBranch", "must be a safe branch name");
    }
    if (
      config.remote !== undefined &&
      checkString(issues, "/remote", null, config.remote) &&
      !safeSegment(config.remote, GIT_SEGMENT)
    ) {
      issues.add("/remote", "must be a safe remote name");
    }
    if (config.integration !== undefined) {
      checkIntegration(issues, config.integration);
    }
    if (
      config.coordinator !== undefined &&
      checkString(issues, "/coordinator", null, config.coordinator)
    ) {
      try {
        coordinator = resolveAddress(apps, config.coordinator)[0];
      } catch (error) {
        if (!(error instanceof AddressError)) {
          throw error;
        }
        issues.add("/coordinator", error.message);
      }
    }
  }
  issues.throwIfAny(configFile);
  const config = value as Json;
  return {
    ...(config.appStateRoot === undefined ? {} : { appStateRoot: LEGACY_STATE_DIR }),
    apps,
    ...(coordinator === undefined ? {} : { coordinator }),
    ...(config.defaultBranch === undefined
      ? {}
      : { defaultBranch: config.defaultBranch as string }),
    ...(config.integration === undefined
      ? {}
      : { integration: config.integration as unknown as Integration }),
    ...(config.remote === undefined ? {} : { remote: config.remote as string }),
    ...(config.review === undefined
      ? {}
      : { review: config.review as unknown as readonly ReviewStage[] }),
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
