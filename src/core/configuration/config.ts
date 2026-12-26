// The one committed configuration, coordination-kit.json schema 3: apps and their crews, the
// instructions root, the review policy and the launch settings. A project with one app at `.` and a workspace of many
// apps use the same file.
import { type AppCrews, RESERVED_CREWS, slugProblem } from "../address.ts";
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

/** How large the topic summaries of an app's closed work may be, in units of 1024 bytes. */
export interface SummaryLimits {
  readonly maxFileKB: number;
  readonly maxTotalKB: number;
}

export const DEFAULT_SUMMARY_LIMITS: SummaryLimits = { maxFileKB: 10, maxTotalKB: 100 };

/** A configured app with its crews as stored crew keys. */
export interface AppEntry extends AppCrews {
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
  /** The size limits of `docs/summaries/`. */
  readonly summaries: SummaryLimits;
}

export interface WorkspaceConfig {
  readonly schema: 3;
  readonly apps: Readonly<Record<string, AppEntry>>;
  /** The directory, relative to the root, holding instructions for each app without its own. */
  readonly instructionsRoot?: string;
  /** How the root starts sessions; absent when it starts none. */
  readonly launch?: LaunchConfig;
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

/** Validate an app's `summaries` and return its limits, each absent one at its default. */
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

/** Validate one app and return it with stored crew keys, or undefined when invalid. */
function checkApp(issues: Issues, id: string, value: unknown): AppEntry | undefined {
  const at = `/apps/${id}`;
  const before = issues.list.length;
  checkSlug(issues, at, "app ID", id);
  const shape = {
    optional: [
      "instructionsRoot",
      "name",
      "short",
      "crews",
      "defaultCrew",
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
  let crews: string[] = [id];
  let defaultCrew = id;
  if (value.crews === undefined) {
    if (value.defaultCrew !== undefined) {
      issues.add(`${at}/defaultCrew`, "needs crews; a single-crew app's default is its only crew");
    }
  } else if (checkArray(issues, `${at}/crews`, { unique: true }, value.crews)) {
    if (value.crews.length < 2) {
      issues.add(`${at}/crews`, "must list at least two crews; omit it for a single-crew app");
    }
    value.crews.forEach((crew, index) => {
      checkSlug(issues, `${at}/crews/${index}`, "crew", crew);
    });
    crews = value.crews.map((crew) => `${id}/${String(crew)}`);
    if (value.defaultCrew === undefined) {
      issues.add(
        `${at}/defaultCrew`,
        "is required with crews: name the crew msg send and crew join use for APP",
      );
    } else if (
      checkSlug(issues, `${at}/defaultCrew`, "crew", value.defaultCrew) &&
      !value.crews.includes(value.defaultCrew)
    ) {
      issues.add(`${at}/defaultCrew`, `must be one of the crews of ${id}`);
    }
    defaultCrew = `${id}/${String(value.defaultCrew)}`;
  }
  for (const key of crews) {
    if (RESERVED_CREWS.includes(key)) {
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
    crews,
    defaultCrew,
    name: (value.name as string | undefined) ?? id,
    path: value.path as string,
    short: (value.short as string | undefined) ?? id,
    summaries,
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
 * Validate coordination-kit.json and return it with each app's crews as stored crew keys. Every
 * problem is reported with its JSON pointer.
 */
export function validateConfig(value: unknown, configFile = CONFIG_FILE_NAME): WorkspaceConfig {
  const issues = new Issues();
  const shape = {
    optional: ["instructionsRoot", "launch", "review"],
    required: ["schema", "apps"],
  };
  const apps: Record<string, AppEntry> = {};
  let launch: LaunchConfig | undefined;
  if (checkObject(issues, "", shape, value)) {
    const config: Json = value;
    if (config.schema !== 3) {
      issues.add("/schema", "must be 3");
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
    if (config.launch !== undefined) {
      launch = checkLaunch(issues, config.launch);
    }
    checkReviewStages(issues, config.review);
  }
  issues.throwIfAny(configFile);
  const config = value as Json;
  return {
    apps,
    ...(config.instructionsRoot === undefined
      ? {}
      : { instructionsRoot: config.instructionsRoot as string }),
    ...(launch === undefined ? {} : { launch }),
    ...(config.review === undefined
      ? {}
      : { review: reviewStages(config.review as Record<string, unknown>[]) }),
    schema: 3,
  };
}

/** Every configured crew key. */
export function crewKeys(config: Pick<WorkspaceConfig, "apps">): string[] {
  return Object.values(config.apps).flatMap((app) => app.crews);
}

/** The crews of a configured app, or none. */
export function appCrewKeys(config: Pick<WorkspaceConfig, "apps">, app: string): readonly string[] {
  return Object.hasOwn(config.apps, app) ? config.apps[app]!.crews : [];
}

/** The app a stored crew key belongs to. */
export function appOfCrew(config: Pick<WorkspaceConfig, "apps">, crew: string): string | null {
  const app = crew.split("/")[0]!;
  return Object.hasOwn(config.apps, app) && config.apps[app]!.crews.includes(crew) ? app : null;
}
