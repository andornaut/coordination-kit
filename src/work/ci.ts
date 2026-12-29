// The CI wait of `work close`: read every CI run the forge reports on a commit until none is still
// running or the wait ends. A commit without runs passes once the forge has had time to register
// them. A push of several commits runs CI on the last one only, a newer push may cancel the runs of
// an earlier one, and a later commit may repair what failed. So a commit that did not pass takes the
// reading of the first later commit that did or still runs. A project whose remote names no GitHub
// repository has no CI to wait for.
import { createForge, type ForgeCi, ForgeError } from "../adapters/forge/index.ts";
import { ReasonedStoreError, StoreError } from "../store/types.ts";
import type { CiClock, WorkContext } from "./context.ts";
import { type RemoteForge, remoteForge } from "./forgeRemote.ts";
import { type Project, projectCheckout, projectGitFailed, projectRemote } from "./projects.ts";

export type { CiClock } from "./context.ts";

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

/** How many later commits a commit that did not pass looks for one that did in. */
const CI_LATER_COMMITS = 20;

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

/** Whether the commit's runs decide: it has some, and they passed or still run. */
const decides = ({ runs, state }: ForgeCi) =>
  runs.length > 0 && (state === "passed" || state === "pending");

/**
 * Reads the CI runs on `sha`, or when they do not decide those on the first of `later` that do.
 * When none does, the first failed reading is the result, else the first cancelled one. A repeat starts at
 * the commit that decided, whose runs may fail or be cancelled meanwhile, or at the newest one while none
 * has runs, as only its push may be recent.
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
    const readings = [own];
    for (const [index, commit] of commits.entries()) {
      const reading = read(commit);
      if (decides(reading)) {
        commits = commits.slice(index);
        return reading;
      }
      readings.push(reading);
    }
    const stopped =
      readings.find(({ state }) => state === "failed") ??
      readings.find(({ state }) => state === "cancelled");
    if (stopped !== undefined) {
      return stopped;
    }
    commits = commits.slice(-1);
    return own;
  };
}

/** The first commits with `sha` in them that the project's published default branch was at, oldest first. */
export function laterCommits(context: WorkContext, project: Project, sha: string): string[] {
  const range = `${sha}..refs/remotes/${projectRemote(project)}/${project.branch}`;
  const list = (option: string) =>
    context
      .git(projectCheckout(project), ["rev-list", "--reverse", option, range])
      .split("\n")
      .filter((line) => line !== "");
  try {
    // Git lists nothing with both options at once when `sha` is not the last commit of a merged branch.
    const containing = new Set(list("--ancestry-path"));
    return list("--first-parent")
      .filter((commit) => containing.has(commit))
      .slice(0, CI_LATER_COMMITS);
  } catch (error) {
    // `work close` has read this branch already, so a failure here is Git's, not a missing branch.
    throw projectGitFailed(error);
  }
}

/**
 * Every CI run on `sha`, or on the first later commit that passed when it did not, once none is still
 * running or `timeoutSeconds` pass. Undefined when the checkout has no remote or its remote names no
 * GitHub repository: then there is no CI to wait for. A forge failure is refused with its code.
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
