// How an item that needs a pull request reaches the default branch: the commands for the agent, and what
// GitHub says about the merge. Only people merge, and the kit opens no pull request itself.
import {
  branchPullRequests,
  type MergedPullRequest,
  mergedPullRequests,
  type PullRequest,
} from "../adapters/forge/index.ts";
import { shellWord } from "../core/cli/command.ts";
import { type GitRunner, refTip } from "../core/git.ts";
import { ReasonedStoreError, reasonLine, StoreError } from "../store/types.ts";
import type { WorkRecord } from "../store/work-records/work.ts";
import type { CommittedWorkFile } from "./committed.ts";
import type { WorkContext } from "./context.ts";
import { forgeFailed, remoteForge } from "./forgeRemote.ts";
import { contains } from "./itemFiles.ts";
import { needs } from "./needs.ts";
import { defaultBranchRef, type Project, projectCheckout, projectRemote } from "./projects.ts";

interface PullRequestItem {
  readonly project: Project;
  readonly id: string;
  readonly file: Pick<
    CommittedWorkFile,
    "branch" | "fields" | "path" | "status" | "text" | "title"
  >;
}

export interface PullRequestSteps {
  /** The branch that the pull request is merged into. */
  readonly base: string;
  /**
   * The commands that open the draft: the push of the branch, until the remote has it, and the one that
   * opens it. None while the branch has no commit of its own.
   */
  readonly open: readonly string[];
  /** The command that marks it as ready for review. */
  readonly ready: string;
}

/** The GitHub repository, `OWNER/REPO`, of a project whose item needs a pull request. */
export function pullRequestRepository(git: GitRunner, project: Project): string {
  try {
    return remoteForge(git, projectCheckout(project), projectRemote(project)).repository;
  } catch (error) {
    if (
      error instanceof StoreError &&
      (error.code === "project-forge-unconfigured" || error.code === "remote-missing")
    ) {
      throw new ReasonedStoreError(
        "project-forge-unconfigured",
        "an item that needs a pull request needs a project whose Git remote is on github.com",
      );
    }
    throw error;
  }
}

/** The full name of the item's branch as last fetched. */
const remoteBranch = (project: Project, id: string) =>
  `refs/remotes/${projectRemote(project)}/${id}`;

/**
 * The remote branch of the item, such as `origin/ID`, when it has every commit of the local one and more:
 * the local one then only has to follow it. Null otherwise.
 */
export function newerRemote(git: GitRunner, project: Project, id: string): string | null {
  if (project.remote === null) {
    return null;
  }
  const checkout = projectCheckout(project);
  const local = `refs/heads/${id}`;
  const [here, there] = [local, remoteBranch(project, id)].map((ref) => refTip(git, checkout, ref));
  return here !== undefined &&
    there !== undefined &&
    here !== there &&
    contains(git, checkout, there, here)
    ? `${project.remote}/${id}`
    : null;
}

/** The command that marks the draft of item `id` as ready, with the option for its repository if known. */
const readyCommand = (id: string, repository?: string) =>
  `gh pr ready ${id}${repository === undefined ? "" : ` --repo ${repository}`}`;

/** The commands for the pull request that the item needs, or null for an item that needs none. */
export function pullRequestSteps(
  { git, layout }: Pick<WorkContext, "git" | "layout">,
  item: PullRequestItem,
  record: WorkRecord | null,
): PullRequestSteps | null {
  const { file, id, project } = item;
  if (!needs(layout, item, record, "pr")) {
    return null;
  }
  const checkout = projectCheckout(project);
  let repository: string;
  try {
    repository = pullRequestRepository(git, project);
  } catch (error) {
    if (
      error instanceof StoreError &&
      (error.code === "project-forge-unconfigured" || error.code === "remote-ambiguous")
    ) {
      // `work take` refuses the item with the reason.
      return { base: project.branch, open: [], ready: readyCommand(id) };
    }
    throw error;
  }
  const title = shellWord(file.title === null ? id : `${id}: ${file.title}`);
  const create =
    `gh pr create --draft --repo ${repository} --base ${shellWord(project.branch)} --head ${id} ` +
    `--title ${title} --body ${shellWord(`Work file: ${file.path}`)}`;
  const push = `git -C ${shellWord(checkout)} push -u ${shellWord(projectRemote(project))} ${id}`;
  const local = `refs/heads/${id}`;
  const open =
    refTip(git, checkout, remoteBranch(project, id)) !== undefined
      ? [create]
      : refTip(git, checkout, local) === undefined ||
          contains(git, checkout, defaultBranchRef(project), local)
        ? []
        : [push, create];
  return { base: project.branch, open, ready: readyCommand(id, repository) };
}

/**
 * What the agent does first to open the draft, or about one that it may have opened; empty while the
 * branch has no commit. `again` is the `work take` that prints the next command.
 */
export function openingSteps(pr: PullRequestSteps | null, again: string): string[] {
  const [first, second] = pr?.open ?? [];
  if (first === undefined) {
    return [];
  }
  return second === undefined
    ? [`Unless the branch has a pull request, run \`${first}\`. Push after each commit.`]
    : [
        `Run \`${first}\`.`,
        `Run \`${second}\`.`,
        `Run \`${again}\` again, which prints the next command.`,
      ];
}

/** What the agent does between the finished change and `work close`. */
export const landing = ({ base, ready }: PullRequestSteps, path: string, id: string): string =>
  `commit status: done in ${path} on branch ${id}, push it, run ${ready}, wait until a person merged ` +
  `the pull request, pull branch ${base}`;

/** Why an item whose work file is not done on the default branch cannot close yet. */
export async function unmergedReason(
  context: WorkContext,
  { id, project }: Pick<PullRequestItem, "id" | "project">,
): Promise<string> {
  const { branch } = project;
  const ready = readyCommand(id, pullRequestRepository(context.git, project));
  const pull = (await readBranches(context.env, context.git, project, [id]))[0]!;
  if (pull === null) {
    return reasonLine(
      `branch ${id} has no pull request into ${branch}; work take ${project.id}:${id} prints the command`,
    );
  }
  const name = `pull request #${pull.number}`;
  switch (pull.state) {
    case "draft":
      return reasonLine(
        `${name} is a draft; push status: done on branch ${id}, run ${ready}, and wait until a ` +
          "person merged it",
      );
    case "merged":
      return reasonLine(
        pull.merged !== null &&
          contains(context.git, projectCheckout(project), defaultBranchRef(project), pull.merged)
          ? `${name} is merged, but the work file on branch ${branch} is not done; set it with another ` +
              `pull request from branch ${id}`
          : `${name} is merged, and branch ${branch} here lacks it; pull ${branch}, then retry`,
      );
    case "closed":
      return reasonLine(
        `${name} was closed without a merge; reopen it, or set status: cancelled on branch ${id}`,
      );
    default:
      return `${name} is not merged yet; a person merges it, then pull ${branch}`;
  }
}

/** The pull request into the default branch of each of BRANCHES; null for one without. */
export async function readBranches(
  env: NodeJS.ProcessEnv,
  git: GitRunner,
  project: Project,
  branches: readonly string[],
): Promise<(PullRequest | null)[]> {
  const repository = pullRequestRepository(git, project);
  try {
    return await branchPullRequests(env, repository, project.branch, branches);
  } catch (error) {
    throw forgeFailed(error);
  }
}

/**
 * Whether the merge of PULL brought COMMIT, which the default branch has. A commit that is on the default
 * branch as the pull request had it came by a merge commit or by a direct push, because GitHub makes
 * new commits for a squash and a rebase. A rebase keeps the author date and the message of each.
 */
function brought(
  git: GitRunner,
  checkout: string,
  { commits, head, merged }: MergedPullRequest,
  commit: string,
): boolean {
  if (merged === null || merged === head || !contains(git, checkout, merged, commit)) {
    return false;
  }
  const [first, second] = git(checkout, ["show", "-s", "--format=%P", merged]).trim().split(" ");
  if (second !== undefined) {
    return !contains(git, checkout, first!, commit);
  }
  if (commits.some(({ id }) => id === commit)) {
    return false;
  }
  if (commit === merged) {
    return true;
  }
  const key = (authored: number, message: string) => `${authored}\n${message.trim()}`;
  const own = new Set(commits.map(({ authored, message }) => key(authored, message)));
  // A squash has a date of its own, so the commits before it do not count as the pull request's.
  const range = [`--max-count=${commits.length + 1}`, `${commit}~1..${merged}`];
  const entries = git(checkout, ["log", "-z", "--format=%at%n%B", ...range])
    .split("\0")
    .filter((entry) => entry !== "");
  return entries.length <= commits.length && entries.every((entry) => own.has(entry.trim()));
}

/**
 * The merged pull request that brought the last of COMMITS to the default branch; it refuses when none
 * brought one of them.
 */
export async function requireMerged(
  { env, git }: WorkContext,
  { id, project }: Pick<PullRequestItem, "id" | "project">,
  commits: readonly string[],
): Promise<PullRequest | null> {
  const repository = pullRequestRepository(git, project);
  let pulls: readonly MergedPullRequest[];
  try {
    pulls = await mergedPullRequests(env, repository, project.branch, id);
  } catch (error) {
    throw forgeFailed(error);
  }
  let last: PullRequest | null = null;
  for (const commit of commits) {
    last = pulls.find((pull) => brought(git, projectCheckout(project), pull, commit)) ?? null;
    if (last === null) {
      throw new ReasonedStoreError(
        "pull-request-required",
        reasonLine(
          `the release of the item has commit ${commit.slice(0, 12)}, which no merged pull request of ` +
            `branch ${id} brought to ${project.branch}`,
        ),
      );
    }
  }
  return last;
}

/**
 * How to delete the branch of an item, whose merged pull request is PULL: `-D` when GitHub merged its
 * last commit. Null for an item that closes from its branch: nothing here says that its commits are
 * anywhere else.
 */
export function branchDeletion(
  git: GitRunner,
  { file, id, project }: Pick<PullRequestItem, "file" | "id" | "project">,
  pull: PullRequest | null,
): "-D" | "-d" | null {
  if (file.branch !== project.branch) {
    return null;
  }
  const tip = refTip(git, projectCheckout(project), `refs/heads/${id}`);
  return pull !== null && tip === pull.head ? "-D" : "-d";
}
