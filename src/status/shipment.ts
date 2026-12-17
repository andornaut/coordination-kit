// Match tracked work against recorded stages, Git history and release tags.
import type { GitRunner, History } from "../core/git.ts";
import { GIT_OBJECT_ID } from "../core/ids.ts";
import type { WorkEvidence } from "../store/work-records/work.ts";
import type { ShipmentPath } from "../workfiles/files.ts";
import {
  deploymentMarks,
  type DeployPoint,
  type Landing,
  reachable,
  releasePoints,
} from "./delivery.ts";

export interface GitDeployment {
  readonly sha: string;
  readonly at: string;
  readonly tag: string;
}

function gitDeployment(point: DeployPoint): GitDeployment {
  return { at: point.at, sha: point.sha, tag: point.tag };
}

/** Build the history indexes once for all work in one app. */
export function createShipmentMatcher(
  git: GitRunner,
  {
    history,
    needsReleaseMarks,
    path,
  }: {
    readonly history: History;
    readonly needsReleaseMarks: boolean;
    /** The checkout to run Git in. */
    readonly path: string;
  },
) {
  const onOrigin = history.originMain === null ? null : reachable(history, history.originMain);
  const releaseMarks = needsReleaseMarks
    ? deploymentMarks(history, releasePoints(history))
    : new Map<string, DeployPoint>();
  const revisions = new Map(history.commits.map((commit) => [commit.sha, commit]));
  const exactRevision = (sha: string) => {
    const full = revisions.get(sha);
    if (full !== undefined) {
      return full;
    }
    const matches = history.commits.filter((commit) => commit.sha.startsWith(sha));
    return matches.length === 1 ? matches[0] : undefined;
  };
  const retainedAncestry = new Map<string, boolean>();
  const retainedCommitCovers = (merge: string, deployment: string): boolean => {
    if (!GIT_OBJECT_ID.test(merge) || !GIT_OBJECT_ID.test(deployment)) {
      return false;
    }
    const key = `${merge}:${deployment}`;
    const cached = retainedAncestry.get(key);
    if (cached !== undefined) {
      return cached;
    }
    let covered = false;
    try {
      git(path, ["merge-base", "--is-ancestor", merge, deployment]);
      covered = true;
    } catch {
      // Divergent history or a missing commit object is not evidence.
    }
    retainedAncestry.set(key, covered);
    return covered;
  };

  return ({
    evidence,
    inferredLanding,
    work,
  }: {
    readonly evidence: readonly WorkEvidence[];
    readonly inferredLanding: Landing | null;
    readonly work: {
      readonly id: string;
      readonly shipment: ShipmentPath | null;
      readonly status: string | null;
    };
  }) => {
    const merged = evidence.findLast(({ stage }) => stage === "merged");
    const mergedCommit = merged === undefined ? undefined : exactRevision(merged.sha);
    const recordedLanding: Landing | null =
      mergedCommit === undefined
        ? null
        : { at: mergedCommit.at, rule: "recorded-merge", sha: mergedCommit.sha };
    const land = merged === undefined ? inferredLanding : recordedLanding;
    const confirmedLanding = land?.rule === "recorded-merge" || land?.rule === "done-flip";
    const coversLanding = (sha: string): boolean => {
      if (merged === undefined) {
        return false;
      }
      const deliveryCommit = exactRevision(sha);
      if (deliveryCommit !== undefined && mergedCommit !== undefined) {
        return (
          deliveryCommit.sha === mergedCommit.sha ||
          reachable(history, deliveryCommit.sha).has(mergedCommit.sha)
        );
      }
      // Both SHAs come from this item's structured evidence. The original commits
      // can remain in Git after main's history changes.
      return retainedCommitCovers(mergedCommit?.sha ?? merged.sha, deliveryCommit?.sha ?? sha);
    };
    const noDeclaredLanding = work.shipment === null && merged === undefined;
    const storeDeployed =
      work.shipment !== "source" &&
      evidence.some(({ sha, stage }) => {
        // Undeclared work accepts either delivery stage.
        const expected =
          work.shipment === "release"
            ? stage === "published"
            : stage === "deployed" || (work.shipment === null && stage === "published");
        return expected && ((work.status === "done" && noDeclaredLanding) || coversLanding(sha));
      });
    const publishedSource =
      work.shipment === "source" &&
      mergedCommit !== undefined &&
      onOrigin?.has(mergedCommit.sha) === true &&
      evidence.some(
        ({ sha, stage }) => stage === "verified" && exactRevision(sha)?.sha === mergedCommit.sha,
      );
    const covering =
      land === null || work.shipment !== "release" ? undefined : releaseMarks.get(land.sha);
    const deployed = confirmedLanding && covering !== undefined ? gitDeployment(covering) : null;
    const heuristicDeployment =
      confirmedLanding || covering === undefined ? null : gitDeployment(covering);
    return {
      delivery: {
        deployed,
        heuristicDeployment,
        landing: land,
        onOrigin: land === null || onOrigin === null ? null : onOrigin.has(land.sha),
      },
      deployed: storeDeployed || deployed !== null,
      deployedAt: deployed?.at ?? null,
      landed: merged !== undefined || confirmedLanding,
      landedAt: confirmedLanding ? land.at : null,
      publishedSource,
      source: {
        deployment: storeDeployed
          ? ("store" as const)
          : deployed === null
            ? null
            : ("git" as const),
        landing:
          merged !== undefined ? ("store" as const) : confirmedLanding ? ("git" as const) : null,
      },
    };
  };
}
