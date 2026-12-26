import {
  checkArray,
  checkBoolean,
  checkInteger,
  checkObject,
  checkString,
  isRecord,
  type Issues,
} from "../validate.ts";

export interface ReviewStage {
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
    /** A file tracked in the project's checkout that replaces the kit's review instructions. */
    readonly instructions?: string;
  }[];
}

const label = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/u;
const PATH_SEGMENT = /^[a-zA-Z0-9_.-]{1,128}$/u;

/** `value` must be a path relative to the root of the project's checkout, inside it. */
function checkInstructions(issues: Issues, at: string, value: unknown): void {
  if (!checkString(issues, at, null, value)) {
    return;
  }
  const inside = (part: string) => PATH_SEGMENT.test(part) && part !== "." && part !== "..";
  if (!value.split("/").every(inside)) {
    issues.add(at, "must be a relative path inside the project's checkout");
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
    const keys = { optional: ["instructions"], required: ["name", "model"] };
    if (!checkObject(issues, path, keys, reviewer)) {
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
    if (reviewer.instructions !== undefined) {
      checkInstructions(issues, `${path}/instructions`, reviewer.instructions);
    }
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
    if (isRecord(stage) && stage.type === "ai") {
      checkAiStage(issues, at, stage);
      if (ai) {
        issues.add(at, "AI review can appear once");
      }
      ai = true;
    } else {
      issues.add(at, "must be an AI review stage");
    }
  }
}
