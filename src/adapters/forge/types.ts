export type GitHubMergeMethod = "merge" | "squash" | "rebase";

/** A GitHub repository on github.com, `OWNER/REPO`. */
export interface ForgeTarget {
  readonly repository: string;
  readonly mergeMethod?: GitHubMergeMethod;
}

export type ForgeRunner = (command: "gh", args: readonly string[], input?: string) => string;

export interface ForgeHead {
  readonly head: string;
  readonly base: string;
  readonly headSha: string;
}

export interface ForgeCreate extends ForgeHead {
  readonly title: string;
  readonly body: string;
}

export interface ForgeReview extends ForgeHead {
  readonly number: number;
  readonly url: string;
  readonly state: "open" | "closed" | "merged";
  readonly mergeSha: string | null;
}

export interface ForgeMerge {
  readonly number: number;
  readonly headSha: string;
  readonly base?: string;
}

/** A CI run's state: `pending` until it finishes, then `passed` or `failed`. */
export type ForgeCiState = "passed" | "pending" | "failed";

/** One CI run on a commit: a GitHub check run or commit status. */
export interface ForgeRun {
  readonly name: string;
  readonly state: ForgeCiState;
}

/**
 * Every CI run the forge reports on a commit and their combined state: `failed` when any run
 * failed, else `pending` while any runs, else `passed`, also when there are none.
 */
export interface ForgeCi {
  readonly sha: string;
  readonly state: ForgeCiState;
  readonly runs: readonly ForgeRun[];
}

export interface ForgeAdapter {
  /** Call only after the user explicitly requests creation for the pushed head. */
  create(input: ForgeCreate): ForgeReview;
  read(number: number): ForgeReview;
  /** Call only after exact approval for this review and head. */
  merge(input: ForgeMerge): ForgeReview;
  /** One reading of the CI runs on `sha`. */
  readCi(sha: string): ForgeCi;
}

export type ForgeFailure =
  | "forge-target-invalid"
  | "forge-input-invalid"
  | "forge-cli-unavailable"
  | "forge-request-failed"
  | "forge-response-invalid"
  | "forge-review-mismatch"
  | "forge-head-mismatch"
  | "forge-create-unconfirmed"
  | "forge-merge-unconfirmed";

export class ForgeError extends Error {
  readonly code: ForgeFailure;

  constructor(code: ForgeFailure) {
    super(code);
    this.code = code;
  }
}

/** One CI run as listed: a rerun of the same `key` with a higher `id` replaces it. */
export interface CheckObservation {
  readonly id: number;
  readonly key: string;
  readonly name: string;
  readonly state: ForgeCiState;
}

export interface ForgeService {
  branchSha(branch: string): string;
  findOpen(head: string, base: string): readonly ForgeReview[];
  create(input: ForgeCreate): ForgeReview;
  read(number: number): ForgeReview;
  merge(input: ForgeMerge): void;
  runs(sha: string): readonly CheckObservation[];
}
