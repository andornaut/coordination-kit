import { type Api, number, object, pages, text } from "./api.ts";
import {
  type CheckObservation,
  type ForgeCiState,
  ForgeError,
  type ForgeService,
} from "./types.ts";

/** A check run passes only with `success` or `skipped`, as Delivery Kit's CI watch requires. */
function runState(status: unknown, conclusion: unknown): ForgeCiState {
  if (status !== "completed") {
    return "pending";
  }
  return conclusion === "success" || conclusion === "skipped" ? "passed" : "failed";
}

function statusState(state: unknown): ForgeCiState {
  if (state === "success") {
    return "passed";
  }
  return state === "pending" ? "pending" : "failed";
}

export function github(api: Api, repository: string): ForgeService {
  const project = `repos/${repository}`;
  return {
    runs(commit) {
      const commitPath = `${project}/commits/${commit}`;
      const checkRuns = pages(
        api,
        `${commitPath}/check-runs`,
        { filter: "all" },
        (payload) => object(payload).check_runs,
      ).map((row): CheckObservation => {
        if (row.head_sha !== commit) {
          throw new ForgeError("forge-response-invalid");
        }
        const name = text(row.name);
        return {
          id: number(row.id),
          key: `run:${name}`,
          name,
          state: runState(row.status, row.conclusion),
        };
      });
      const statuses = pages(api, `${commitPath}/status`, {}, (payload) => {
        const row = object(payload);
        if (row.sha !== commit) {
          throw new ForgeError("forge-response-invalid");
        }
        return row.statuses;
      }).map((row): CheckObservation => {
        const name = text(row.context);
        return { id: number(row.id), key: `status:${name}`, name, state: statusState(row.state) };
      });
      return [...checkRuns, ...statuses];
    },
  };
}
