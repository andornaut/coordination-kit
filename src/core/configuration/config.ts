// The one committed configuration, coordination-kit.json schema 2: apps and their roles, review
// policy, and the project's Git and forge settings. A project
// with one app at `.` and a workspace of many apps use the same file.
import { type AppRoles, RESERVED_ROLES, ROLE_KEY_PATTERN, slugProblem } from "../address.ts";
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
import {
  checkReviewStages,
  GITHUB_MERGE_METHODS,
  type PrReviewStage,
  type ReviewStage,
  stringReviewerModels,
} from "./review.ts";

export const CONFIG_FILE_NAME = "coordination-kit.json";
export const STATE_DIR_NAME = ".coordination-kit";
export const LEGACY_STATE_DIR = "var";

/** A configured app with its roles as stored role keys. */
export interface AppEntry extends AppRoles {
  /** Display name, defaulting to the app ID. */
  readonly name: string;
  /** Short name for other tools' labels, a slug defaulting to the app ID. */
  readonly short: string;
  /** The app's directory relative to the configuration root, inside some Git checkout. */
  readonly path: string;
  /** The directory, relative to the root, holding the app's briefs; overrides the top-level one. */
  readonly briefRoot?: string;
}

export interface WorkspaceConfig {
  readonly schema: 2;
  readonly apps: Readonly<Record<string, AppEntry>>;
  /** The directory, relative to the root, holding briefs for each app without its own. */
  readonly briefRoot?: string;
  /** Deprecated keys the file still has, each still accepted; omitted when none. */
  readonly deprecated?: readonly DeprecatedKey[];
  /**
   * Former app IDs and role keys, each with the current name `rename` gave it. History recorded
   * under a former name reads under the current one.
   */
  readonly renamed?: Readonly<Record<string, string>>;
  /** Review stages; the PR stage carries GitHub's merge method. */
  readonly review?: readonly ReviewStage[];
  /** Deprecated: overrides the default branch derived from each app's checkout. */
  readonly defaultBranch?: string;
  readonly remote?: string;
  /** CI check names that must pass on a candidate before merge and on the merge commit. */
  readonly requiredChecks?: readonly string[];
}

/** A deprecated key of the configuration file: its JSON pointer and the change that replaces it. */
export interface DeprecatedKey {
  readonly pointer: string;
  readonly message: string;
}

/** The name of a single-role app's one role: it names the role's worktree, never its address. */
export const SINGLE_ROLE_NAME = "default";

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const GIT_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CHECK_NAME = /^[^\p{C}]{1,128}$/u;

/** Keys earlier schemas used, with the change that replaces each. */
const REPLACED: Readonly<Record<string, string>> = {
  appStateRoot: "remove it; Delivery Kit keeps its own state in .delivery-kit/",
  compaction: "remove it; store prune shrinks the store",
  kits: "list each kit as an app with its path",
  project: "list the project as an app with path . (and its roles, if several)",
  sharedRoles: "list each shared role as a single-role app",
  timezone: "remove it; schedules use the system time zone",
  wakeMinutes: "remove it; scheduled reviews were removed",
};

/**
 * Keys Coordination Kit 20 still accepts, with the change that replaces each: `coordinator` with
 * any value, ignored, and `integration` validated and mapped to the keys that replace it.
 * CLEANUP (added 2026-12-17): move each to REPLACED in Coordination Kit 21, once no configuration
 * has it.
 */
const DEPRECATED: Readonly<Record<string, string>> = {
  coordinator:
    "is ignored and removed in Coordination Kit 21: the role of the app at . receives wake " +
    "failure reports; remove it",
  integration:
    "is removed in Coordination Kit 21: move requiredChecks to the top level and mergeMethod " +
    'to the {"type": "pr"} review stage',
};

/** CLEANUP (added 2026-12-17): Coordination Kit 21 refuses a reviewer's string `model`. */
const STRING_REVIEWER_MODEL =
  "runs with Codex from either harness and is removed in Coordination Kit 21: replace it with " +
  '{"codex": MODEL, "claude": MODEL}, or {"codex": MODEL} to run the reviewer only in Codex sessions';

/**
 * CLEANUP (added 2026-12-17): Coordination Kit 21 refuses `defaultBranch`; each app's default
 * branch is derived from its checkout.
 */
const DEFAULT_BRANCH =
  "overrides the default branch derived from each app's checkout and is removed in Coordination " +
  "Kit 21: run git remote set-head REMOTE --auto in each checkout, then remove it";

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

/** Integration keys earlier schemas used: the remote URL now names the forge and project. */
const DERIVED_INTEGRATION = ["provider", "repository", "hostname"];

function checkRequiredChecks(issues: Issues, at: string, value: unknown): void {
  if (checkArray(issues, at, { unique: true }, value)) {
    value.forEach((name, index) => {
      const path = `${at}/${index}`;
      if (checkString(issues, path, CHECK_NAME, name) && name.trim() !== name) {
        issues.add(path, "must not have leading or trailing whitespace");
      }
    });
  }
}

/**
 * The deprecated `integration` object: each value is checked and must not also be set where it
 * now belongs, top-level `requiredChecks` or the PR review stage's `mergeMethod`.
 */
function checkIntegration(issues: Issues, config: Json): void {
  const value = config.integration;
  const at = "/integration";
  if (isObject(value)) {
    for (const key of DERIVED_INTEGRATION) {
      if (Object.hasOwn(value, key)) {
        issues.add(
          `${at}/${key}`,
          "was removed in Coordination Kit 20: the remote URL names the forge and project",
        );
      }
    }
  }
  const shape = {
    optional: ["requiredChecks", "mergeMethod", ...DERIVED_INTEGRATION],
    required: [],
  };
  if (!checkObject(issues, at, shape, value)) {
    return;
  }
  if (value.requiredChecks !== undefined) {
    checkRequiredChecks(issues, `${at}/requiredChecks`, value.requiredChecks);
    if (config.requiredChecks !== undefined) {
      issues.add(`${at}/requiredChecks`, "is also set as /requiredChecks; keep only that one");
    }
  }
  if (value.mergeMethod !== undefined) {
    checkEnum(issues, `${at}/mergeMethod`, GITHUB_MERGE_METHODS, value.mergeMethod);
    const stages = Array.isArray(config.review) ? (config.review as unknown[]) : [];
    const pr = stages.findIndex((stage) => isObject(stage) && stage.type === "pr");
    if (pr >= 0 && (stages[pr] as Json).mergeMethod !== undefined) {
      issues.add(
        `${at}/mergeMethod`,
        `is also set as /review/${pr}/mergeMethod; keep only that one`,
      );
    }
  }
}

/**
 * The review stages with the deprecated `integration.mergeMethod` moved onto the PR stage. Without
 * a PR stage the merge method had no effect, and it maps to nothing.
 */
function reviewStages(config: Json): readonly ReviewStage[] | undefined {
  const stages = config.review as unknown as readonly ReviewStage[] | undefined;
  const mergeMethod = (config.integration as Json | undefined)?.mergeMethod as
    PrReviewStage["mergeMethod"] | undefined;
  return mergeMethod === undefined
    ? stages
    : stages?.map((stage) => (stage.type === "pr" ? { ...stage, mergeMethod } : stage));
}

/** Validate one app and return it with stored role keys, or undefined when invalid. */
function checkApp(issues: Issues, id: string, value: unknown): AppEntry | undefined {
  const at = `/apps/${id}`;
  const before = issues.list.length;
  checkSlug(issues, at, "app ID", id);
  const shape = {
    optional: ["briefRoot", "name", "short", "roles", "defaultRole"],
    required: ["path"],
  };
  if (!checkObject(issues, at, shape, value)) {
    return undefined;
  }
  if (value.name !== undefined) {
    checkName(issues, `${at}/name`, NAME_PATTERN, value.name);
  }
  if (value.short !== undefined) {
    checkSlug(issues, `${at}/short`, "short name", value.short);
  }
  checkRelativePath(issues, `${at}/path`, value.path);
  if (value.briefRoot !== undefined) {
    checkRelativePath(issues, `${at}/briefRoot`, value.briefRoot);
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
      if (checkSlug(issues, `${at}/roles/${index}`, "role", role) && role === SINGLE_ROLE_NAME) {
        issues.add(`${at}/roles/${index}`, `is reserved for a single-role app's one role`);
      }
    });
    roles = value.roles.map((role) => `${id}/${String(role)}`);
    if (value.defaultRole === undefined) {
      issues.add(
        `${at}/defaultRole`,
        "is required with roles: name the role msg send and join use for APP",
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
    ...(value.briefRoot === undefined ? {} : { briefRoot: value.briefRoot as string }),
    defaultRole,
    name: (value.name as string | undefined) ?? id,
    path: value.path as string,
    roles,
    short: (value.short as string | undefined) ?? id,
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
 * Each former name maps to a current one of the same form: a former app ID to a configured app,
 * a former role key `APP/ROLE` to a configured role key. A former name is never configured again.
 */
function checkRenamed(issues: Issues, apps: Readonly<Record<string, AppEntry>>, value: unknown) {
  if (!checkMap(issues, "/renamed", value)) {
    return;
  }
  const configured = new Set(Object.values(apps).flatMap((app) => app.roles));
  for (const [former, current] of Object.entries(value)) {
    const at = `/renamed/${former}`;
    if (!ROLE_KEY_PATTERN.test(former) || RESERVED_ROLES.includes(former)) {
      issues.add(at, "must be a former app ID or APP/ROLE");
      continue;
    }
    if (typeof current !== "string" || former.includes("/") !== current.includes("/")) {
      issues.add(at, "must name an app for an app, or APP/ROLE for a role");
      continue;
    }
    if (Object.hasOwn(apps, former) || configured.has(former)) {
      issues.add(at, "is configured; a former name cannot be reused");
      continue;
    }
    if (current.includes("/") ? !configured.has(current) : !Object.hasOwn(apps, current)) {
      issues.add(at, `must name a configured ${current.includes("/") ? "role" : "app"}`);
    }
  }
}

/**
 * The current name of an app ID or role key: its own entry in `renamed`, else, for a role key,
 * the current name of its app. An app-valued name (`app`) maps only through app entries.
 */
export function currentName(
  config: Pick<WorkspaceConfig, "renamed">,
  name: string,
  kind: "app" | "role" = "role",
): string {
  const renamed = config.renamed;
  if (renamed === undefined) {
    return name;
  }
  if (kind === "app") {
    return name.includes("/") || !Object.hasOwn(renamed, name) ? name : renamed[name]!;
  }
  if (Object.hasOwn(renamed, name)) {
    return renamed[name]!;
  }
  const at = name.indexOf("/");
  const app = at < 0 ? undefined : name.slice(0, at);
  return app !== undefined && Object.hasOwn(renamed, app)
    ? `${renamed[app]!}${name.slice(at)}`
    : name;
}

/**
 * Validate coordination-kit.json and return it with each app's roles as stored role keys and the
 * deprecated keys it has. Every problem is reported with its JSON pointer.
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
      "briefRoot",
      "defaultBranch",
      "remote",
      "renamed",
      "requiredChecks",
      "review",
      ...Object.keys(REPLACED),
      ...Object.keys(DEPRECATED),
    ],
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
    if (config.briefRoot !== undefined) {
      checkRelativePath(issues, "/briefRoot", config.briefRoot);
    }
    checkReviewStages(issues, config.review);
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
    if (config.requiredChecks !== undefined) {
      checkRequiredChecks(issues, "/requiredChecks", config.requiredChecks);
    }
    if (config.integration !== undefined) {
      checkIntegration(issues, config);
    }
  }
  if (isObject(value) && value.renamed !== undefined) {
    checkRenamed(issues, apps, value.renamed);
  }
  issues.throwIfAny(configFile);
  const config = value as Json;
  const requiredChecks = (config.requiredChecks ??
    (config.integration as Json | undefined)?.requiredChecks) as readonly string[] | undefined;
  const deprecated = [
    ...Object.entries(DEPRECATED)
      .filter(([key]) => Object.hasOwn(config, key))
      .map(([key, message]) => ({ message, pointer: `/${key}` })),
    ...(config.defaultBranch === undefined
      ? []
      : [{ message: DEFAULT_BRANCH, pointer: "/defaultBranch" }]),
    ...stringReviewerModels(config.review as ReviewStage[] | undefined).map((pointer) => ({
      message: STRING_REVIEWER_MODEL,
      pointer,
    })),
  ];
  return {
    apps,
    ...(config.briefRoot === undefined ? {} : { briefRoot: config.briefRoot as string }),
    ...(deprecated.length === 0 ? {} : { deprecated }),
    ...(config.defaultBranch === undefined
      ? {}
      : { defaultBranch: config.defaultBranch as string }),
    ...(config.remote === undefined ? {} : { remote: config.remote as string }),
    ...(config.renamed === undefined
      ? {}
      : { renamed: config.renamed as Readonly<Record<string, string>> }),
    ...(requiredChecks === undefined ? {} : { requiredChecks }),
    ...(config.review === undefined ? {} : { review: reviewStages(config)! }),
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
