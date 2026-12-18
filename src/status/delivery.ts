// Delivery evidence from one history pass: each item's landing commit on `main`, reachability from
// `main` and `origin/main`, and the first release tag that contains a commit. Pure functions over
// the parsed history; nothing here runs git.
import type { Commit, CommitRef, History } from "../core/git.ts";
import { WORK_ID_SOURCE } from "../core/ids.ts";

const ID_TOKEN = new RegExp(`(?<![\\w-])(${WORK_ID_SOURCE})(?!\\w)`, "g");

type LandingRule = "recorded-merge" | "done-flip" | "id" | "title";

export interface Landing {
  readonly sha: string;
  readonly at: string;
  /** The recorded merge, historical status change, or a commit ID/title citation. */
  readonly rule: LandingRule;
}

interface LandingItem {
  readonly id: string;
  /** The work file path relative to its checkout. */
  readonly path: string;
  readonly title: string | null;
  /** Explicit outcome paths do not treat a later bookkeeping commit as the implementation. */
  readonly legacyDoneFlip?: boolean;
}

interface Landings {
  readonly landing: ReadonlyMap<string, Landing>;
  /** The oldest commit on `main` that added each item's work file (its proposal or approval). */
  readonly addedIn: ReadonlyMap<string, string>;
}

/** Every commit reachable from `tip`, from the parsed parent links. */
export function reachable(history: History, tip: string | null): Set<string> {
  const parents = new Map(history.commits.map((commit) => [commit.sha, commit.parents]));
  const seen = new Set<string>();
  const stack = tip === null ? [] : [tip];
  while (stack.length > 0) {
    const sha = stack.pop()!;
    if (seen.has(sha) || !parents.has(sha)) {
      continue;
    }
    seen.add(sha);
    stack.push(...parents.get(sha)!);
  }
  return seen;
}

function bookkeeping(commit: Commit, docs: string): boolean {
  return commit.changes.every((change) =>
    [change.path, ...(change.from === undefined ? [] : [change.from])].every(
      (path) => path.startsWith(`${docs}work/`) || path.startsWith(`${docs}design/`),
    ),
  );
}

/**
 * The landing commit of each item. Primary: the first commit on `main` whose change sets the work
 * file's front matter to `status: done` (integration sets `done` in the merge), from `doneAt`.
 * Otherwise the oldest commit reachable from local `main` that is not bookkeeping and whose
 * message names the ID as a whole token, or whose subject equals the item's title. Bookkeeping
 * commits change only the app's docs/work/ and docs/design/, or add the item's work file.
 * `within` is the app directory relative to its checkout, `""` at the root.
 */
export function findLandings(
  history: History,
  onMain: ReadonlySet<string>,
  items: readonly LandingItem[],
  doneAt: ReadonlyMap<string, CommitRef>,
  within = "",
): Landings {
  const docs = within === "" ? "docs/" : `${within}/docs/`;
  const ids = new Set(items.map((item) => item.id));
  const owner = new Map(items.map((item) => [item.path, item.id]));
  const byTitle = new Map<string, string[]>();
  for (const item of items) {
    if (item.title !== null && item.title !== "") {
      byTitle.set(item.title, [...(byTitle.get(item.title) ?? []), item.id]);
    }
  }
  const landing = new Map<string, Landing>();
  const addedIn = new Map<string, string>();
  // Newest first: the last assignment for an item is its oldest qualifying commit.
  for (const commit of history.commits) {
    if (!onMain.has(commit.sha)) {
      continue;
    }
    const cited = new Map<string, LandingRule>();
    const added = new Set<string>();
    for (const match of commit.message.matchAll(ID_TOKEN)) {
      const id = match[1]!;
      if (ids.has(id) && !cited.has(id)) {
        cited.set(id, "id");
      }
    }
    for (const id of byTitle.get(commit.subject) ?? []) {
      if (!cited.has(id)) {
        cited.set(id, "title");
      }
    }
    for (const change of commit.changes) {
      const id = owner.get(change.path);
      if (id !== undefined && ["A", "R", "C"].includes(change.status)) {
        added.add(id);
        addedIn.set(id, commit.sha);
      }
    }
    if (!bookkeeping(commit, docs)) {
      for (const [id, rule] of cited) {
        if (!added.has(id)) {
          landing.set(id, { at: commit.at, rule, sha: commit.sha });
        }
      }
    }
  }
  for (const item of items) {
    const flip = item.legacyDoneFlip === false ? undefined : doneAt.get(item.path);
    if (flip !== undefined) {
      landing.set(item.id, { at: flip.at, rule: "done-flip", sha: flip.sha });
    }
  }
  return { addedIn, landing };
}

export interface DeployPoint {
  readonly sha: string;
  readonly at: string;
  readonly tag: string;
  /** Chronological order key: the commit time in milliseconds. */
  readonly order: bigint;
}

/**
 * The first deployment containing each commit. Points are taken in chronological order; each marks
 * the commits it reaches that no earlier point reached, so the marked set stays closed under
 * ancestry and every commit is visited once.
 */
export function deploymentMarks(
  history: History,
  points: readonly DeployPoint[],
): Map<string, DeployPoint> {
  const parents = new Map(history.commits.map((commit) => [commit.sha, commit.parents]));
  const marks = new Map<string, DeployPoint>();
  const ordered = [...points].sort((left, right) =>
    left.order === right.order ? 0 : left.order < right.order ? -1 : 1,
  );
  for (const point of ordered) {
    const stack = [point.sha];
    while (stack.length > 0) {
      const sha = stack.pop()!;
      if (marks.has(sha) || !parents.has(sha)) {
        continue;
      }
      marks.set(sha, point);
      stack.push(...parents.get(sha)!);
    }
  }
  return marks;
}

/** Each release tag in the history as a deployment point, timed by its commit. */
export function releasePoints(history: History): DeployPoint[] {
  return history.commits.flatMap((commit) =>
    commit.tags.map((tag) => ({
      at: commit.at,
      order: BigInt(Date.parse(commit.at)),
      sha: commit.sha,
      tag,
    })),
  );
}
