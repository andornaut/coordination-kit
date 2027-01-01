// The pull requests of the open items that need one, for `status`: one request to GitHub for each project
// that has such an item, and none without one.
import type { Problem } from "../core/cli/io.ts";
import type { Layout } from "../core/configuration/layout.ts";
import type { GitRunner } from "../core/git.ts";
import { ReasonedStoreError, StoreError } from "../store/types.ts";
import { listProjects, projectNamed } from "../work/projects.ts";
import { readBranches } from "../work/pullRequest.ts";
import type { StatusReport } from "./collect.ts";
import type { ProjectWork, StatusItem } from "./projectWork.ts";

/** `report` with what GitHub says of its pull requests. What it cannot say stays unknown, with a warning. */
export async function withPullRequests(
  env: NodeJS.ProcessEnv,
  git: GitRunner,
  layout: Layout,
  report: StatusReport,
): Promise<StatusReport> {
  const asks = (work: ProjectWork) =>
    (work.items ?? []).filter(({ pr }) => pr !== null).map(({ id }) => id);
  if (report.work.every((work) => asks(work).length === 0)) {
    return report;
  }
  const projects = listProjects(git, layout);
  const warnings: Problem[] = [];
  const work = await Promise.all(
    report.work.map(async (work): Promise<ProjectWork> => {
      const ids = asks(work);
      if (ids.length === 0) {
        return work;
      }
      try {
        const pulls = await readBranches(env, git, projectNamed(projects, work.project), ids);
        const items = work.items!.map((item): StatusItem => {
          const pull = item.pr === null ? undefined : pulls[ids.indexOf(item.id)];
          return pull === undefined
            ? item
            : { ...item, pr: { number: pull?.number ?? null, state: pull?.state ?? "none" } };
        });
        return { ...work, items };
      } catch (error) {
        if (!(error instanceof StoreError)) {
          throw error;
        }
        const reason = error instanceof ReasonedStoreError ? `: ${error.reason}` : "";
        warnings.push({
          code: error.code,
          message: `its pull requests could not be read${reason}`,
          subject: work.project,
        });
        return work;
      }
    }),
  );
  return { ...report, warnings: [...report.warnings, ...warnings], work };
}
