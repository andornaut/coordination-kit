// The CI wait of `work close`: read every CI run the forge reports on a commit until none is still
// running or the wait ends. A commit without runs passes once the forge has had time to register
// them. A push of several commits runs CI on the last one only, and a newer push may cancel the
// runs of an earlier one, so a commit without a complete result takes the reading of the first
// later commit that has one. A project whose remote names no GitHub repository has no CI to wait
// for.
import { createForge, type ForgeCi, ForgeError } from "../adapters/forge/index.ts";
import { ReasonedStoreError, StoreError } from "../store/types.ts";
import type { WorkContext } from "./context.ts";
import { type RemoteForge, remoteForge } from "./forgeRemote.ts";
import { type Project, projectCheckout, projectGitFailed, projectRemote } from "./projects.ts";

/** How long `work close` waits for CI by default. */
export const CI_TIMEOUT_SECONDS = 1800;
/** The longest wait `--ci-timeout` accepts. */
export const CI_TIMEOUT_MAX_SECONDS = 86_400;
/** How often a wait reads the forge again. */
export const CI_POLL_SECONDS = 30;
/** How long a commit without CI runs stays pending. */
export const CI_NO_RUNS_SETTLE_SECONDS = 120;

/** How many failed forge requests in a row end a wait. */
const CI_FAILED_READS = 3;

/** How many later commits a commit without a complete CI result looks for one in. */
const CI_LATER_COMMITS = 20;

/** The clock a CI wait reads and sleeps on; tests replace it. */
export interface CiClock {
  /** Milliseconds since the epoch. */
  readonly now: () => number;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

const SYSTEM_CI_CLOCK: CiClock = {
  now: () => Date.now(),
  sleep: (milliseconds) =>
    new Promise((resolve) => {
      setTimeout(resolve, milliseconds);
    }),
};

/**
 * Read the CI runs with `read` until none is pending, then return that reading. A reading without
 * runs is pending until `CI_NO_RUNS_SETTLE_SECONDS` have passed since the wait started. A reading
 * at the end of `timeoutSeconds` that is still pending is returned as is. A timeout of 0 reads
 * once, and a commit without runs then passes. A failed forge request is read again; the wait ends
 * with the failure after `CI_FAILED_READS` in a row, or when its time ends on one.
 */
export async function waitForCi(
  clock: CiClock,
  timeoutSeconds: number,
  read: () => ForgeCi,
): Promise<ForgeCi> {
  const start = clock.now();
  const deadline = start + timeoutSeconds * 1000;
  let failures = 0;
  for (;;) {
    let reading: ForgeCi | undefined;
    let failure: unknown;
    try {
      reading = read();
      failures = 0;
      if (
        reading.runs.length === 0 &&
        timeoutSeconds > 0 &&
        clock.now() - start < CI_NO_RUNS_SETTLE_SECONDS * 1000
      ) {
        reading = { ...reading, state: "pending" };
      }
    } catch (error) {
      if (!(error instanceof ForgeError && error.code === "forge-request-failed")) {
        throw error;
      }
      failure = error;
      failures += 1;
      if (failures >= CI_FAILED_READS) {
        throw error;
      }
    }
    if (reading !== undefined && reading.state !== "pending") {
      return reading;
    }
    if (clock.now() + CI_POLL_SECONDS * 1000 > deadline) {
      if (reading === undefined) {
        throw failure;
      }
      return reading;
    }
    // Each reading waits for the previous one: the forge is polled, not read in parallel.
    // eslint-disable-next-line no-await-in-loop
    await clock.sleep(CI_POLL_SECONDS * 1000);
  }
}

/** Whether the commit's runs decide: it has some, and none that counts was cancelled. */
const decides = ({ runs, state }: ForgeCi) => runs.length > 0 && state !== "cancelled";

/**
 * Reads the CI runs on `sha`, or when they do not decide those on the first of `later` that do.
 * When none does, the first cancelled reading is the result. A repeat starts at the commit that
 * decided, whose runs may be cancelled meanwhile, or at the newest one while none has runs, as only
 * its push may be recent.
 */
export function ciReader(
  read: (sha: string) => ForgeCi,
  sha: string,
  later: readonly string[],
): () => ForgeCi {
  let commits = later;
  return () => {
    const own = read(sha);
    if (decides(own)) {
      return own;
    }
    let cancelled = own.state === "cancelled" ? own : undefined;
    for (const [index, commit] of commits.entries()) {
      const reading = read(commit);
      if (decides(reading)) {
        commits = commits.slice(index);
        return reading;
      }
      if (reading.state === "cancelled") {
        cancelled ??= reading;
      }
    }
    if (cancelled !== undefined) {
      return cancelled;
    }
    commits = commits.slice(-1);
    return own;
  };
}

/** The first commits after `sha` on the project's published default branch, oldest first. */
function laterCommits(context: WorkContext, project: Project, sha: string): string[] {
  let listed: string;
  try {
    listed = context.git(projectCheckout(project), [
      "rev-list",
      "--reverse",
      "--ancestry-path",
      `${sha}..refs/remotes/${projectRemote(project)}/${project.branch}`,
    ]);
  } catch (error) {
    // `work close` has read this branch already, so a failure here is Git's, not a missing branch.
    throw projectGitFailed(error);
  }
  return listed
    .split("\n")
    .filter((line) => line !== "")
    .slice(0, CI_LATER_COMMITS);
}

/**
 * Every CI run on `sha`, or on the first later commit with a complete result when it has none, once
 * none is still running or `timeoutSeconds` pass. Undefined when the checkout has no remote or its
 * remote names no GitHub repository: then there is no CI to wait for. A forge failure is refused
 * with its code.
 */
export async function defaultBranchCi(
  context: WorkContext,
  project: Project,
  sha: string,
  timeoutSeconds = CI_TIMEOUT_SECONDS,
): Promise<ForgeCi | undefined> {
  const checkout = projectCheckout(project);
  if (project.remotes.length === 0) {
    return undefined;
  }
  let found: RemoteForge;
  try {
    found = remoteForge(context.git, checkout, projectRemote(project));
  } catch (error) {
    if (error instanceof StoreError) {
      if (error.code === "project-forge-unconfigured") {
        return undefined;
      }
      throw error;
    }
    throw projectGitFailed(error);
  }
  const forge = createForge(found);
  const later = laterCommits(context, project, sha);
  try {
    return await waitForCi(
      context.ciClock ?? SYSTEM_CI_CLOCK,
      timeoutSeconds,
      ciReader((commit) => forge.readCi(commit), sha, later),
    );
  } catch (error) {
    if (error instanceof ForgeError) {
      throw error.code === "forge-request-failed"
        ? new ReasonedStoreError(
            error.code,
            "the forge could not be read; check that gh is logged in (gh auth status) and can " +
              "read the repository, then retry",
          )
        : new StoreError(error.code);
    }
    throw error;
  }
}
