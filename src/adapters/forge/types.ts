/** Where every repository is. */
export const HOST = "github.com";

/** A GitHub repository on github.com, `OWNER/REPO`. */
export interface ForgeTarget {
  readonly repository: string;
}

export type ForgeRunner = (command: "gh", args: readonly string[]) => string;

/** A CI run's state: `pending` until it finishes, then `passed`, `failed` or `cancelled`. */
export type ForgeCiState = "passed" | "pending" | "failed" | "cancelled";

/** One CI run on a commit: a GitHub check run or commit status. */
interface ForgeRun {
  readonly name: string;
  readonly state: ForgeCiState;
}

/**
 * Every CI run the forge reports on a commit and their combined state: `failed` when any run
 * failed, else `pending` while any runs, else `cancelled` when any was, else `passed`, also when
 * there are none.
 */
export interface ForgeCi {
  readonly sha: string;
  readonly state: ForgeCiState;
  readonly runs: readonly ForgeRun[];
}

export interface ForgeAdapter {
  /** One reading of the CI runs on `sha`. */
  readCi(sha: string): ForgeCi;
}

type ForgeFailure =
  | "forge-target-invalid"
  | "forge-input-invalid"
  | "forge-cli-unavailable"
  | "forge-request-failed"
  | "forge-response-invalid";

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
