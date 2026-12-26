// The one committed configuration, coordination-kit.json schema 4: projects and their roles, the
// instructions root, the review policy and the launch settings. A standalone root with one project
// at `.` and a workspace of many projects use the same file.
import { type ProjectRoles, RESERVED_ADDRESSES, slugProblem } from "../address.ts";
import {
  checkArray,
  checkBoolean,
  checkInteger,
  checkMap,
  checkName,
  checkObject,
  checkRelativePath,
  Issues,
  type Json,
} from "../validate.ts";
import { checkLaunch, type LaunchConfig } from "./launch.ts";
import { checkReviewStages, type ReviewStage, reviewStages } from "./review.ts";

export const CONFIG_FILE_NAME = "coordination-kit.json";
export const STATE_DIR_NAME = ".coordination-kit";

/** How large the topic summaries of a project's closed work may be, in units of 1024 bytes. */
export interface SummaryLimits {
  readonly maxFileKB: number;
  readonly maxTotalKB: number;
}

export const DEFAULT_SUMMARY_LIMITS: SummaryLimits = { maxFileKB: 10, maxTotalKB: 100 };

/** A configured project with its roles as stored addresses. */
export interface ProjectEntry extends ProjectRoles {
  /** Display name of at most 32 characters, defaulting to the project ID when it fits. */
  readonly name: string;
  /** Short name for other tools' labels, a slug of at most eight characters. */
  readonly short: string;
  /** The project's directory relative to the configuration root, inside some Git checkout. */
  readonly path: string;
  /**
   * The directory, relative to the root, holding the project's instructions; overrides the
   * top-level one.
   */
  readonly instructionsRoot?: string;
  /** Whether `work sync` may share the project's work on its journal branch; default false. */
  readonly workSync: boolean;
  /** The size limits of `docs/summaries/`. */
  readonly summaries: SummaryLimits;
}

export interface WorkspaceConfig {
  readonly schema: 4;
  readonly projects: Readonly<Record<string, ProjectEntry>>;
  /** The directory, relative to the root, holding instructions for each project without its own. */
  readonly instructionsRoot?: string;
  /** How the root starts sessions, with the default of each absent key. */
  readonly launch: LaunchConfig;
  /** Review stages: at most one AI review. */
  readonly review?: readonly ReviewStage[];
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;
const MAX_NAME_LENGTH = 32;
export const MAX_SHORT_LENGTH = 8;

function checkSlug(issues: Issues, at: string, what: string, value: unknown): value is string {
  if (typeof value !== "string") {
    return issues.add(at, "must be a string");
  }
  const problem = slugProblem(value);
  return problem === null || issues.add(at, `${what} ${JSON.stringify(value)} ${problem}`);
}

/** Validate a project's `summaries` and return its limits, each absent one at its default. */
function checkSummaries(issues: Issues, at: string, value: unknown): SummaryLimits {
  if (
    value === undefined ||
    !checkObject(issues, at, { optional: ["maxFileKB", "maxTotalKB"], required: [] }, value)
  ) {
    return DEFAULT_SUMMARY_LIMITS;
  }
  for (const [key, limit] of Object.entries(value)) {
    checkInteger(issues, `${at}/${key}`, { min: 1 }, limit);
  }
  const limits = { ...DEFAULT_SUMMARY_LIMITS, ...value } as SummaryLimits;
  if (limits.maxFileKB > limits.maxTotalKB) {
    issues.add(at, `maxFileKB ${limits.maxFileKB} exceeds maxTotalKB ${limits.maxTotalKB}`);
  }
  return limits;
}

/** Validate one project and return it with stored addresses, or undefined when invalid. */
function checkProject(issues: Issues, id: string, value: unknown): ProjectEntry | undefined {
  const at = `/projects/${id}`;
  const before = issues.list.length;
  checkSlug(issues, at, "project ID", id);
  const shape = {
    optional: [
      "instructionsRoot",
      "name",
      "short",
      "roles",
      "defaultRole",
      "summaries",
      "workSync",
    ],
    required: ["path"],
  };
  if (!checkObject(issues, at, shape, value)) {
    return undefined;
  }
  if (typeof value.name === "string" && value.name.length > MAX_NAME_LENGTH) {
    issues.add(`${at}/name`, `must be at most ${MAX_NAME_LENGTH} characters`);
  } else if (value.name !== undefined) {
    checkName(issues, `${at}/name`, NAME_PATTERN, value.name);
  }
  if (typeof value.short === "string" && value.short.length > MAX_SHORT_LENGTH) {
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
  const summaries = checkSummaries(issues, `${at}/summaries`, value.summaries);
  let roles: string[] = [id];
  let defaultRole = id;
  if (value.roles === undefined) {
    if (value.defaultRole !== undefined) {
      issues.add(
        `${at}/defaultRole`,
        "needs roles; a single-role project's default is its only role",
      );
    }
  } else if (checkArray(issues, `${at}/roles`, { unique: true }, value.roles)) {
    if (value.roles.length < 2) {
      issues.add(`${at}/roles`, "must list at least two roles; omit it for a single-role project");
    }
    value.roles.forEach((role, index) => {
      checkSlug(issues, `${at}/roles/${index}`, "role", role);
    });
    roles = value.roles.map((role) => `${id}/${String(role)}`);
    if (value.defaultRole === undefined) {
      issues.add(
        `${at}/defaultRole`,
        "is required with roles: name the role msg send and session join use for PROJECT",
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
    if (RESERVED_ADDRESSES.includes(key)) {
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
    summaries,
    workSync: value.workSync === true,
  };
}

/** Each short name is unique and names no other project. */
function checkShorts(issues: Issues, projects: Readonly<Record<string, ProjectEntry>>): void {
  const owners = new Map<string, string>();
  for (const [id, project] of Object.entries(projects)) {
    const other = owners.get(project.short);
    if (other !== undefined) {
      issues.add(
        `/projects/${id}/short`,
        `${JSON.stringify(project.short)} is also the short name of ${other}`,
      );
    } else if (project.short !== id && Object.hasOwn(projects, project.short)) {
      issues.add(
        `/projects/${id}/short`,
        `${JSON.stringify(project.short)} is the ID of another project`,
      );
    }
    owners.set(project.short, id);
  }
}

/**
 * Validate coordination-kit.json and return it with each project's roles as stored addresses. Every
 * problem is reported with its JSON pointer.
 */
export function validateConfig(value: unknown, configFile = CONFIG_FILE_NAME): WorkspaceConfig {
  const issues = new Issues();
  const shape = {
    optional: ["instructionsRoot", "launch", "review"],
    required: ["schema", "projects"],
  };
  const projects: Record<string, ProjectEntry> = {};
  let launch: LaunchConfig | undefined;
  if (checkObject(issues, "", shape, value)) {
    const config: Json = value;
    if (config.schema !== 4) {
      issues.add("/schema", "must be 4");
    }
    if (checkMap(issues, "/projects", config.projects)) {
      if (Object.keys(config.projects).length === 0) {
        issues.add("/projects", "must configure at least one project");
      }
      for (const [id, entry] of Object.entries(config.projects)) {
        const project = checkProject(issues, id, entry);
        if (project !== undefined) {
          projects[id] = project;
        }
      }
    }
    checkShorts(issues, projects);
    if (config.instructionsRoot !== undefined) {
      checkRelativePath(issues, "/instructionsRoot", config.instructionsRoot);
    }
    launch = checkLaunch(issues, config.launch);
    checkReviewStages(issues, config.review);
  }
  issues.throwIfAny(configFile);
  const config = value as Json;
  return {
    projects,
    ...(config.instructionsRoot === undefined
      ? {}
      : { instructionsRoot: config.instructionsRoot as string }),
    launch: launch!,
    ...(config.review === undefined
      ? {}
      : { review: reviewStages(config.review as Record<string, unknown>[]) }),
    schema: 4,
  };
}

/** Every configured address. */
export function roleAddresses(config: Pick<WorkspaceConfig, "projects">): string[] {
  return Object.values(config.projects).flatMap((project) => project.roles);
}

/** The roles of a configured project, or none. */
export function projectAddresses(
  config: Pick<WorkspaceConfig, "projects">,
  project: string,
): readonly string[] {
  return Object.hasOwn(config.projects, project) ? config.projects[project]!.roles : [];
}

/** The project a stored address belongs to. */
export function projectOfAddress(
  config: Pick<WorkspaceConfig, "projects">,
  address: string,
): string | null {
  const project = address.split("/")[0]!;
  return Object.hasOwn(config.projects, project) &&
    config.projects[project]!.roles.includes(address)
    ? project
    : null;
}
