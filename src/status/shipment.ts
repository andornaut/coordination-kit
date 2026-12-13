// Match tracked work against recorded stages, Git history and delivery receipts.
import type { GitRunner, History } from "../core/git.ts";
import type { WorkEvidence } from "../store/work-records/work.ts";
import type { ShipmentPath } from "../workfiles/files.ts";
import {
  deploymentMarks,
  type DeployPoint,
  type Landing,
  reachable,
  releasePoints,
  workListings,
} from "./delivery.ts";
import type { DeploymentChannel } from "./derive.ts";

export interface GitDeployment {
  readonly sha: string;
  readonly at: string | null;
  readonly via: DeployPoint["via"];
  readonly tag: string | null;
  readonly matched: "landing" | "work-list";
}

function gitDeployment(point: DeployPoint, matched: GitDeployment["matched"]): GitDeployment {
  return { at: point.at, matched, sha: point.sha, tag: point.tag, via: point.via };
}

/** A last-deploy point contributes activity only for the revision it names. */
function coveringTime(deployed: GitDeployment | null, citation: Landing | null): string | null {
  return deployed?.via === "last-deploy" &&
    deployed.matched === "landing" &&
    deployed.sha !== citation?.sha
    ? null
    : (deployed?.at ?? null);
}

/** Build the history indexes once for all work in one repository. */
export function createShipmentMatcher(
  git: GitRunner,
  {
    channel,
    history,
    needsReleaseMarks,
    onMain,
    path,
    points,
  }: {
    readonly channel: DeploymentChannel;
    readonly history: History;
    readonly needsReleaseMarks: boolean;
    readonly onMain: ReadonlySet<string>;
    readonly path: string;
    readonly points: readonly DeployPoint[];
  },
) {
  const onOrigin = history.originMain === null ? null : reachable(history, history.originMain);
  const reachablePoints = points.filter(
    ({ sha }) => onMain.has(sha) || onOrigin?.has(sha) === true,
  );
  const marks = deploymentMarks(history, reachablePoints);
  const listed = workListings(reachablePoints);
  const releaseMarks =
    channel === "release-tag"
      ? marks
      : needsReleaseMarks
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
  const fullSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
  const retainedCommitCovers = (merge: string, deployment: string): boolean => {
    if (!fullSha.test(merge) || !fullSha.test(deployment)) {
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
    const explicit = work.shipment !== null;
    const noDeclaredLanding = !explicit && merged === undefined;
    const storeDeployed =
      work.shipment !== "source" &&
      evidence.some(({ sha, stage }) => {
        const expected =
          work.shipment === "release"
            ? stage === "published"
            : stage === "deployed" ||
              (!explicit && channel === "release-tag" && stage === "published");
        return expected && ((work.status === "done" && noDeclaredLanding) || coversLanding(sha));
      });
    const publishedSource =
      work.shipment === "source" &&
      mergedCommit !== undefined &&
      onOrigin?.has(mergedCommit.sha) === true &&
      evidence.some(
        ({ sha, stage }) => stage === "verified" && exactRevision(sha)?.sha === mergedCommit.sha,
      );
    const effectiveMarks = work.shipment === "release" ? releaseMarks : marks;
    const covering =
      land === null ||
      work.shipment === "source" ||
      (work.shipment === "deployment" && channel !== "bus")
        ? undefined
        : effectiveMarks.get(land.sha);
    const confirmedCoverage = confirmedLanding ? covering : undefined;
    const listing = noDeclaredLanding ? listed.get(work.id) : undefined;
    const deployed =
      listing !== undefined &&
      (confirmedCoverage === undefined || listing.order < confirmedCoverage.order)
        ? gitDeployment(listing, "work-list")
        : confirmedCoverage === undefined
          ? null
          : gitDeployment(confirmedCoverage, "landing");
    const heuristicDeployment =
      confirmedLanding || covering === undefined ? null : gitDeployment(covering, "landing");
    return {
      delivery: {
        deployed,
        heuristicDeployment,
        landing: land,
        onOrigin: land === null || onOrigin === null ? null : onOrigin.has(land.sha),
      },
      deployed: storeDeployed || deployed !== null,
      deployedAt: coveringTime(deployed, land),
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
