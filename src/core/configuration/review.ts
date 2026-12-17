import {
  checkArray,
  checkBoolean,
  checkEnum,
  checkInteger,
  checkObject,
  checkString,
  isObject,
  type Issues,
} from "../validate.ts";

export interface AiReviewStage {
  readonly type: "ai";
  readonly runByDefault: boolean;
  readonly maxRounds: number;
  readonly blockOnFail: boolean;
  readonly reviewers: readonly {
    readonly name: string;
    readonly model: string | { readonly codex: string; readonly claude: string };
    readonly skill: string;
  }[];
}

/** GitHub's merge methods for a pull request. */
export const GITHUB_MERGE_METHODS = ["merge", "squash", "rebase"] as const;

export interface PrReviewStage {
  readonly type: "pr";
  /** GitHub's merge method for the pull request. */
  readonly mergeMethod?: (typeof GITHUB_MERGE_METHODS)[number];
}

export type ReviewStage = AiReviewStage | PrReviewStage;

const label = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/u;

function checkAiStage(issues: Issues, at: string, stage: Record<string, unknown>): void {
  checkObject(
    issues,
    at,
    {
      required: ["type", "runByDefault", "blockOnFail", "maxRounds", "reviewers"],
    },
    stage,
  );
  checkInteger(issues, `${at}/maxRounds`, { max: 5, min: 1 }, stage.maxRounds);
  checkBoolean(issues, `${at}/runByDefault`, stage.runByDefault);
  checkBoolean(issues, `${at}/blockOnFail`, stage.blockOnFail);
  const reviewers = `${at}/reviewers`;
  if (!checkArray(issues, reviewers, { nonEmpty: true }, stage.reviewers)) {
    return;
  }
  if (stage.reviewers.length > 8) {
    issues.add(reviewers, "at most eight reviewers");
  }
  const names = new Set<string>();
  for (const [index, reviewer] of stage.reviewers.entries()) {
    const path = `${reviewers}/${index}`;
    if (!checkObject(issues, path, { required: ["name", "model", "skill"] }, reviewer)) {
      continue;
    }
    if (checkString(issues, `${path}/name`, label, reviewer.name)) {
      if (names.has(reviewer.name)) {
        issues.add(`${path}/name`, "reviewer names must be unique");
      }
      names.add(reviewer.name);
    }
    const model = `${path}/model`;
    if (typeof reviewer.model === "string") {
      checkString(issues, model, label, reviewer.model);
    } else if (checkObject(issues, model, { required: ["codex", "claude"] }, reviewer.model)) {
      checkString(issues, `${model}/codex`, label, reviewer.model.codex);
      checkString(issues, `${model}/claude`, label, reviewer.model.claude);
    }
    checkString(issues, `${path}/skill`, null, reviewer.skill);
  }
}

export function checkReviewStages(issues: Issues, value: unknown): void {
  if (value === undefined || !checkArray(issues, "/review", {}, value)) {
    return;
  }
  let ai = false;
  let pr = false;
  for (const [index, stage] of value.entries()) {
    const at = `/review/${index}`;
    if (isObject(stage) && stage.type === "ai") {
      checkAiStage(issues, at, stage);
      if (ai || pr) {
        issues.add(at, "AI review can appear once and must precede PR review");
      }
      ai = true;
    } else if (
      checkObject(issues, at, { optional: ["mergeMethod"], required: ["type"] }, stage) &&
      stage.type === "pr" &&
      !pr
    ) {
      if (stage.mergeMethod !== undefined) {
        checkEnum(issues, `${at}/mergeMethod`, GITHUB_MERGE_METHODS, stage.mergeMethod);
      }
      pr = true;
    } else {
      issues.add(at, "must be a single AI or PR stage");
    }
  }
}
