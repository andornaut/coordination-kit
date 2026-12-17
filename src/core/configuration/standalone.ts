import {
  checkArray,
  checkEnum,
  checkInteger,
  checkName,
  checkObject,
  checkString,
  ID_PATTERN,
  Issues,
} from "../validate.ts";
import { checkReviewStages, type ReviewStage } from "./review.ts";

export const STANDALONE_CONFIG_FILE = "coordination-kit.json";
export const STANDALONE_STATE_DIR = ".coordination-kit";
export const PROJECT_PROVIDERS = ["github", "gitlab"] as const;
const GITHUB_MERGE_METHODS = ["merge", "squash", "rebase"] as const;

export interface CompactionConfig {
  readonly keepRecent: number;
  readonly minAgeDays: number;
}

export function checkCompactionConfig(issues: Issues, value: unknown): void {
  if (value === undefined) {
    return;
  }
  if (checkObject(issues, "/compaction", { required: ["keepRecent", "minAgeDays"] }, value)) {
    checkInteger(issues, "/compaction/keepRecent", { min: 0 }, value.keepRecent);
    checkInteger(issues, "/compaction/minAgeDays", { min: 0 }, value.minAgeDays);
  }
}

/** The optional `coordinator`: a configured role key that receives the store's reports. */
export function checkCoordinator(issues: Issues, roles: readonly unknown[], value: unknown): void {
  if (checkString(issues, "/coordinator", null, value) && !roles.includes(value)) {
    issues.add("/coordinator", "must be a configured role");
  }
}

export interface StandaloneConfig {
  readonly schema: 1;
  /** The role key that receives the store's reports, such as repeated wake failures. */
  readonly coordinator?: string;
  readonly project: { readonly id: string; readonly roles: readonly string[] };
  readonly review?: readonly ReviewStage[];
  readonly compaction?: CompactionConfig;
  readonly defaultBranch?: string;
  readonly remote?: string;
  readonly integration?: {
    readonly provider: (typeof PROJECT_PROVIDERS)[number];
    readonly repository: string;
    readonly requiredChecks?: readonly string[];
    readonly hostname?: string;
    readonly mergeMethod?: (typeof GITHUB_MERGE_METHODS)[number];
  };
}

const GIT_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FORGE_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
const HOSTNAME =
  /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const CHECK_NAME = /^[^\p{C}]{1,128}$/u;

function safeSegment(segment: string, pattern: RegExp): boolean {
  return (
    pattern.test(segment) &&
    !segment.includes("..") &&
    !segment.endsWith(".") &&
    !segment.endsWith(".lock")
  );
}

function checkIntegration(issues: Issues, value: unknown): void {
  const at = "/integration";
  if (
    !checkObject(
      issues,
      at,
      {
        optional: ["requiredChecks", "hostname", "mergeMethod"],
        required: ["provider", "repository"],
      },
      value,
    )
  ) {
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

export function validateStandaloneConfig(value: unknown): StandaloneConfig {
  const issues = new Issues();
  const shape = {
    optional: ["compaction", "coordinator", "defaultBranch", "integration", "remote", "review"],
    required: ["schema", "project"],
  };
  if (checkObject(issues, "", shape, value)) {
    if (value.schema !== 1) {
      issues.add("/schema", "must be 1");
    }
    let roles: readonly unknown[] = [];
    if (checkObject(issues, "/project", { required: ["id", "roles"] }, value.project)) {
      checkName(issues, "/project/id", ID_PATTERN, value.project.id);
      if (
        checkArray(issues, "/project/roles", { nonEmpty: true, unique: true }, value.project.roles)
      ) {
        roles = value.project.roles;
        value.project.roles.forEach((role, index) =>
          checkName(issues, `/project/roles/${index}`, ID_PATTERN, role),
        );
      }
    }
    if (value.coordinator !== undefined) {
      checkCoordinator(issues, roles, value.coordinator);
    }
    checkReviewStages(issues, value.review, true);
    checkCompactionConfig(issues, value.compaction);
    if (
      Array.isArray(value.review) &&
      value.review.some((stage) => stage?.type === "pr") &&
      value.integration === undefined
    ) {
      issues.add("/integration", "is required for PR review");
    }
    if (
      value.defaultBranch !== undefined &&
      checkString(issues, "/defaultBranch", null, value.defaultBranch) &&
      (value.defaultBranch === "coordination-kit-work" ||
        !value.defaultBranch.split("/").every((part) => safeSegment(part, GIT_SEGMENT)))
    ) {
      issues.add("/defaultBranch", "must be a safe branch name");
    }
    if (
      value.remote !== undefined &&
      checkString(issues, "/remote", null, value.remote) &&
      !safeSegment(value.remote, GIT_SEGMENT)
    ) {
      issues.add("/remote", "must be a safe remote name");
    }
    if (value.integration !== undefined) {
      checkIntegration(issues, value.integration);
    }
  }
  issues.throwIfAny(STANDALONE_CONFIG_FILE);
  return value as StandaloneConfig;
}
