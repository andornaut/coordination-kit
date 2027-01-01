// The work of each project, for `status`: what is live, what ships next, what is in progress and
// what is planned. It reads the local Git repository without a fetch.
import type { PullRequest } from "../adapters/forge/index.ts";
import type { GitRunner } from "../core/git.ts";
import { errorText } from "../work/failure.ts";
import type { ReviewState } from "../work/review.ts";
import type { PlanState } from "../workfiles/files.ts";
import { CLOSED, type InventoryItem, type WorkInventory } from "./inventory.ts";

/** What Delivery Kit says about a project. */
export interface ProjectDelivery {
  readonly project: string;
  readonly deliveryMode: string | null;
  readonly desiredState: string | null;
  readonly nextDelivery: string | null;
  readonly gateFailed?: true;
  readonly outcome?: {
    readonly ci: unknown;
    readonly deployment: unknown;
    readonly lastDeployedSha: string | null;
    readonly pushSha: string | null;
  };
}

/** What users of a project have. Every field is null when nothing was deployed or tagged. */
interface Live {
  /** The last deployed commit, or else that of the newest tag on the default branch. */
  readonly commit: string | null;
  /** The tag and its time, or null when Delivery Kit names the commit. */
  readonly tag: string | null;
  readonly at: string | null;
}

interface Branch {
  readonly branch: string;
  readonly worktree: string | null;
  /** The time and the subject of its last commit. */
  readonly at: string;
  readonly subject: string;
  /** Whether it has commits that the default branch does not have. */
  readonly ahead: boolean;
}

/** An open work item. Without the store its progress is null. */
export interface StatusItem {
  readonly id: string;
  readonly title: string | null;
  readonly milestone: string | null;
  readonly blocked: boolean | null;
  /** The state of the plan that it needs; null when it needs none. */
  readonly plan: PlanState | null;
  /** The state of the review that it needs; null when it needs none, or without the store. */
  readonly review: ReviewState | null;
  /**
   * The pull request that it needs, by what it waits for or how it ended: `none` without one, and
   * `unknown` when GitHub was not read. Null when it needs none.
   */
  readonly pr: {
    readonly number: number | null;
    readonly state: PullRequest["state"] | "none" | "unknown";
  } | null;
  /** The session that has it, or null. */
  readonly session: string | null;
}

/** The work of a project. Null is unknown. */
export interface ProjectWork {
  readonly project: string;
  readonly live: Live | null;
  /**
   * The subjects of the commits after the live one, newest first: those that Delivery Kit pushed and
   * did not deploy, and those after them. Null also when nothing is live.
   */
  readonly notLive: readonly string[] | null;
  readonly shipsNext: readonly string[] | null;
  /** Null when Delivery Kit does not deliver the project. */
  readonly delivery: {
    readonly mode: string | null;
    readonly state: string | null;
    readonly next: string | null;
    /** Whether the gate failed for the local HEAD, which then does not ship. */
    readonly gateFailed: boolean;
    readonly pushed: string | null;
    readonly ci: unknown;
    readonly deployment: unknown;
  } | null;
  readonly branches: readonly Branch[] | null;
  readonly items: readonly StatusItem[] | null;
}

/** The rows that Git prints in `checkout`, each split at its NUL characters. */
function gitRows(git: GitRunner, checkout: string, args: readonly string[]): string[][] {
  return git(checkout, args)
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\0"));
}

function newestTag(git: GitRunner, checkout: string, main: string): Live {
  const [row] = gitRows(git, checkout, [
    "for-each-ref",
    `--merged=${main}`,
    "--sort=-creatordate",
    "--count=1",
    "--format=%(refname:short)%00%(creatordate:iso-strict)%00%(objectname)%00%(*objectname)",
    "refs/tags",
  ]);
  if (row === undefined) {
    return { at: null, commit: null, tag: null };
  }
  const [tag = "", at = "", object = "", target = ""] = row;
  // An annotated tag names its commit as the target.
  return { at, commit: target || object, tag };
}

/** The branches that have a worktree of their own or commits that `main` lacks, newest first. */
function openBranches(git: GitRunner, checkout: string, main: string): Branch[] {
  const refs = (...filter: string[]) =>
    gitRows(git, checkout, [
      "for-each-ref",
      ...filter,
      "--sort=-committerdate",
      "--format=%(refname:short)%00%(worktreepath)%00%(committerdate:iso-strict)%00%(subject)",
      "refs/heads",
    ]);
  const unmerged = new Set(refs(`--no-merged=${main}`).map(([branch]) => branch));
  return refs()
    .map(([branch = "", worktree = "", at = "", subject = ""]) => ({
      ahead: unmerged.has(branch),
      at,
      branch,
      subject,
      worktree: worktree !== "" && worktree !== checkout ? worktree : null,
    }))
    .filter(({ ahead, worktree }) => ahead || worktree !== null);
}

function statusItem(item: InventoryItem, storeRead: boolean): StatusItem {
  const { assignee, blocked, id, milestone, plan, review, title } = item;
  const pr = item.pr === null ? null : { number: null, state: "unknown" as const };
  return storeRead
    ? { blocked, id, milestone, plan, pr, review, session: assignee, title }
    : { blocked: null, id, milestone: null, plan, pr, review, session: null, title };
}

/** What Git shows of a project whose default branch is at `main`. */
function gitWork(
  git: GitRunner,
  checkout: string,
  main: string,
  delivery: ProjectDelivery | undefined,
  delivered: boolean,
): Pick<ProjectWork, "branches" | "live" | "notLive" | "shipsNext"> {
  const branches = openBranches(git, checkout, main);
  if (!delivered) {
    return { branches, live: null, notLive: null, shipsNext: null };
  }
  const deployed = delivery?.outcome?.lastDeployedSha ?? null;
  const live =
    deployed === null ? newestTag(git, checkout, main) : { at: null, commit: deployed, tag: null };
  if (live.commit === null) {
    return { branches, live, notLive: null, shipsNext: null };
  }
  const after = ["log", "--format=%H%x00%s", `${live.commit}..${main}`];
  const commits = gitRows(git, checkout, after);
  const pushSha = delivery?.outcome?.pushSha ?? null;
  // The pushed commit can be missing in the checkout.
  const pushed =
    pushSha === null ? [] : ["log", "--format=%H", "--ignore-missing", main, `^${pushSha}`];
  const unpushed = new Set(
    (pushed.length === 0 ? commits : gitRows(git, checkout, pushed)).map(([sha]) => sha),
  );
  const subjects = (rows: string[][]) => rows.map(([, subject]) => subject!);
  return {
    branches,
    live,
    notLive: subjects(commits.filter(([sha]) => !unpushed.has(sha))),
    shipsNext: subjects(commits.filter(([sha]) => unpushed.has(sha))),
  };
}

function deliveryOf(delivery: ProjectDelivery | undefined): ProjectWork["delivery"] {
  if (delivery === undefined) {
    return null;
  }
  const { deliveryMode, desiredState, gateFailed = false, nextDelivery, outcome } = delivery;
  return {
    ci: outcome?.ci ?? null,
    deployment: outcome?.deployment ?? null,
    gateFailed,
    mode: deliveryMode,
    next: nextDelivery,
    pushed: outcome?.pushSha ?? null,
    state: desiredState,
  };
}

/**
 * The work of each project of `inventory`, and why a project could not be read. `deliveries` is
 * null when Delivery Kit could not say what is deployed.
 */
export function readProjectWork(
  git: GitRunner,
  { items, projects, store }: WorkInventory,
  deliveries: readonly ProjectDelivery[] | null,
): { readonly work: ProjectWork[]; readonly unread: { project: string; reason: string }[] } {
  const unread: { project: string; reason: string }[] = [];
  const work = projects.map(({ checkout, main, project, reason }): ProjectWork => {
    const found = deliveries?.find((entry) => entry.project === project);
    const known = { delivery: deliveryOf(found), project };
    const open = items
      .filter((item) => item.project === project && !CLOSED.has(item.milestone))
      .map((item) => statusItem(item, store.status !== "unavailable"));
    if (reason !== null || checkout === null) {
      unread.push({ project, reason: reason ?? "it has no checkout" });
      return { ...known, branches: null, items: null, live: null, notLive: null, shipsNext: null };
    }
    if (main === null) {
      // A repository without a commit on its default branch has nothing yet.
      const live = deliveries === null ? null : { at: null, commit: null, tag: null };
      return { ...known, branches: [], items: open, live, notLive: null, shipsNext: null };
    }
    try {
      const read = gitWork(git, checkout, main, found, deliveries !== null);
      return { ...known, ...read, items: open };
    } catch (error) {
      unread.push({ project, reason: errorText(error) });
      return { ...known, branches: null, items: open, live: null, notLive: null, shipsNext: null };
    }
  });
  return { unread, work };
}
