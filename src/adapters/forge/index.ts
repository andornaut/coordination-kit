import { cliApi, isSha, runForge } from "./api.ts";
import { github } from "./github.ts";
import {
  type CheckObservation,
  type ForgeAdapter,
  type ForgeCi,
  type ForgeCiState,
  ForgeError,
  type ForgeRunner,
  type ForgeTarget,
} from "./types.ts";

export type {
  ForgeAdapter,
  ForgeCi,
  ForgeCiState,
  ForgeFailure,
  ForgeRun,
  ForgeRunner,
  ForgeTarget,
} from "./types.ts";
export { ForgeError } from "./types.ts";

const HOST = "github.com";

function validTarget({ repository }: ForgeTarget): boolean {
  const parts = repository.split("/");
  return (
    parts.length === 2 &&
    parts.every((part) => /^[a-z0-9_.-]+$/i.test(part) && part !== "." && part !== "..")
  );
}

/** The latest run of each key, by name, and their combined state. */
export function ciOf(sha: string, observations: readonly CheckObservation[]): ForgeCi {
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
  const states: readonly ForgeCiState[] = runs.map(({ state }) => state);
  const state = states.includes("failed")
    ? "failed"
    : states.includes("pending")
      ? "pending"
      : "passed";
  return { runs, sha, state };
}

export function createForge(target: ForgeTarget, run: ForgeRunner = runForge): ForgeAdapter {
  if (!validTarget(target)) {
    throw new ForgeError("forge-target-invalid");
  }
  const service = github(cliApi("gh", HOST, run), target.repository);
  return {
    readCi(commit) {
      if (!isSha(commit)) {
        throw new ForgeError("forge-input-invalid");
      }
      return ciOf(commit, service.runs(commit));
    },
  };
}
