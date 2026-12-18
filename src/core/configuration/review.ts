import {
  checkArray,
  checkBoolean,
  checkInteger,
  checkObject,
  checkString,
  isObject,
  type Issues,
} from "../validate.ts";

export interface AiReviewStage {
  readonly type: "ai";
  /** Review every item unless it opts out; false reviews only items that opt in. Default false. */
  readonly runByDefault: boolean;
  readonly maxRounds: number;
  /** Refuse ready while findings remain after the last round. Default false. */
  readonly blockOnFail: boolean;
  readonly reviewers: readonly {
    readonly name: string;
    /** The model for each harness the reviewer runs on. */
    readonly model: { readonly codex?: string; readonly claude?: string };
    /** A global skill's slug, or a path tracked in the app's checkout: see `reviewerSkill`. */
    readonly skill: string;
  }[];
}

export type ReviewStage = AiReviewStage;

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
      optional: ["runByDefault", "blockOnFail"],
      required: ["type", "maxRounds", "reviewers"],
    },
    stage,
  );
  checkInteger(issues, `${at}/maxRounds`, { max: 5, min: 1 }, stage.maxRounds);
  for (const key of ["runByDefault", "blockOnFail"]) {
    if (stage[key] !== undefined) {
      checkBoolean(issues, `${at}/${key}`, stage[key]);
    }
  }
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

/** Validated review stages with every omitted Boolean setting false. */
export function reviewStages(value: readonly Record<string, unknown>[]): readonly ReviewStage[] {
  return value.map(
    (stage) =>
      ({
        ...stage,
        blockOnFail: stage.blockOnFail === true,
        runByDefault: stage.runByDefault === true,
      }) as unknown as ReviewStage,
  );
}

export function checkReviewStages(issues: Issues, value: unknown): void {
  if (value === undefined || !checkArray(issues, "/review", {}, value)) {
    return;
  }
  let ai = false;
  for (const [index, stage] of value.entries()) {
    const at = `/review/${index}`;
    if (isObject(stage) && stage.type === "ai") {
      checkAiStage(issues, at, stage);
      if (ai) {
        issues.add(at, "AI review can appear once");
      }
      ai = true;
    } else if (isObject(stage) && stage.type === "pr") {
      issues.add(
        at,
        "is not accepted: remove it; work verify closes an item once its commit is on the " +
          "default branch and every CI run passed",
      );
    } else {
      issues.add(at, "must be an AI review stage");
    }
  }
}
