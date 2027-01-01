import { cliApi, isSha } from "./api.ts";
import { githubRuns } from "./github.ts";
import {
  type CheckObservation,
  type ForgeAdapter,
  type ForgeCi,
  type ForgeCiState,
  ForgeError,
  type ForgeRunner,
  type ForgeTarget,
  HOST,
} from "./types.ts";

export { forgeRunner } from "./api.ts";
export {
  branchPullRequests,
  type MergedPullRequest,
  mergedPullRequests,
  type PullRequest,
} from "./pullRequests.ts";
export type { ForgeCi, ForgeRunner } from "./types.ts";
export { ForgeError } from "./types.ts";

function validTarget({ repository }: ForgeTarget): boolean {
  const parts = repository.split("/");
  return (
    parts.length === 2 &&
    parts.every((part) => /^[a-z0-9_.-]+$/i.test(part) && part !== "." && part !== "..")
  );
}

/** The latest run of each key, by name, and their combined state. */
function ciOf(sha: string, observations: readonly CheckObservation[]): ForgeCi {
  const latest = new Map<string, CheckObservation>();
  for (const observation of observations) {
    if (observation.id > (latest.get(observation.key)?.id ?? 0)) {
      latest.set(observation.key, observation);
    }
  }
  const runs = [...latest.values()]
    .sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : left.id - right.id,
    )
    .map(({ name, state }) => ({ name, state }));
  const order: readonly ForgeCiState[] = ["failed", "pending", "cancelled"];
  const state = order.find((each) => runs.some((run) => run.state === each)) ?? "passed";
  return { runs, sha, state };
}

export function createForge(target: ForgeTarget, run: ForgeRunner): ForgeAdapter {
  if (!validTarget(target)) {
    throw new ForgeError("forge-target-invalid");
  }
  const api = cliApi("gh", HOST, run);
  return {
    readCi(commit) {
      if (!isSha(commit)) {
        throw new ForgeError("forge-input-invalid");
      }
      return ciOf(commit, githubRuns(api, target.repository, commit));
    },
  };
}
