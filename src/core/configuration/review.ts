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
    /** The model for each harness the reviewer runs on. */
    readonly model: { readonly codex?: string; readonly claude?: string };
    /** A global skill's slug, or a path tracked in the app's checkout: see `reviewerSkill`. */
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
/** A global skill's name: a slug, without `/` or `.`. */
const SKILL_SLUG = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;
const PATH_SEGMENT = /^[a-zA-Z0-9_.-]{1,128}$/u;

/** Where a reviewer's criteria come from. */
export type ReviewerSkill = { readonly global: string } | { readonly path: string };

/**
 * A reviewer's `skill`: a slug (no `/` or `.`) names the global skill
 * `~/.claude/skills/NAME/SKILL.md`; anything else is a path in the app's checkout, relative to its
 * root, with `./NAME` for a root file without an extension. Null when it is neither.
 */
export function reviewerSkill(value: string): ReviewerSkill | null {
  if (SKILL_SLUG.test(value)) {
    return { global: value };
  }
  const path = value.startsWith("./") ? value.slice(2) : value;
  return path.split("/").every((part) => PATH_SEGMENT.test(part) && part !== "." && part !== "..")
    ? { path }
    : null;
}

function checkSkill(issues: Issues, at: string, value: unknown): void {
  if (!checkString(issues, at, null, value)) {
    return;
  }
  if (value.startsWith("global:")) {
    issues.add(
      at,
      "the global: prefix is not accepted: name a global skill by its slug; run migrate with " +
        "Coordination Kit 20.5.0 first",
    );
  } else if (reviewerSkill(value) === null) {
    issues.add(at, "must be a global skill slug or a relative path inside the app's checkout");
  }
}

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
      issues.add(model, 'must be an object such as {"codex": MODEL, "claude": MODEL}');
    } else if (
      checkObject(issues, model, { optional: ["codex", "claude"], required: [] }, reviewer.model)
    ) {
      const harnesses = (["codex", "claude"] as const).filter((harness) =>
        Object.hasOwn(reviewer.model as object, harness),
      );
      if (harnesses.length === 0) {
        issues.add(model, "must name a model for codex, claude or both");
      }
      for (const harness of harnesses) {
        checkString(issues, `${model}/${harness}`, label, reviewer.model[harness]);
      }
    }
    checkSkill(issues, `${path}/skill`, reviewer.skill);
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
