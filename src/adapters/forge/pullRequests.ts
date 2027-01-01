// The pull requests of a GitHub repository, read with one GraphQL query: a query changes nothing.
import { runWithin } from "../../core/runWithin.ts";
import { isSha, number, object, text } from "./api.ts";
import { ForgeError, HOST } from "./types.ts";

/** How long a request may take, in ms. */
const TIMEOUT = 10_000;
/** How much of an answer is read, in characters. */
const MAX_ANSWER = 4 * 1024 * 1024;

/** What an open pull request waits for, or how it ended. */
type PullRequestState =
  "draft" | "waits-for-review" | "changes-requested" | "approved" | "merged" | "closed";

/** A pull request from a branch of the repository itself. */
export interface PullRequest {
  readonly number: number;
  readonly state: PullRequestState;
  /** The last commit of its branch. */
  readonly head: string;
  /** The last commit that its merge made or brought; null before the merge. */
  readonly merged: string | null;
}

/** A commit of a pull request, as it was on its branch. */
interface PullRequestCommit {
  readonly id: string;
  /** When it was written, in seconds since the epoch. */
  readonly authored: number;
  readonly message: string;
}

export interface MergedPullRequest extends PullRequest {
  /** The last 100. */
  readonly commits: readonly PullRequestCommit[];
}

const FIELDS =
  "number state isDraft reviewDecision isCrossRepository baseRefName headRefName headRefOid " +
  "mergeCommit { oid }";

/** What QUERY gives of REPOSITORY, `OWNER/REPO`. */
async function repositoryQuery(
  env: NodeJS.ProcessEnv,
  repository: string,
  query: string,
): Promise<Record<string, unknown>> {
  const [owner, name] = repository.split("/").map((part) => JSON.stringify(part));
  const whole = `query { repository(owner: ${owner}, name: ${name}) { ${query} } }`;
  const args = ["api", "--hostname", HOST, "graphql", "-f", `query=${whole}`];
  const limits = { env, grace: 1_000, keep: MAX_ANSWER, timeout: TIMEOUT };
  const { status, stdout } = await runWithin("gh", args, limits).catch((error: unknown) => {
    throw new ForgeError(
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? "forge-cli-unavailable"
        : "forge-request-failed",
    );
  });
  // Its stderr may hold credentials in a debug mode.
  if (status !== 0) {
    throw new ForgeError("forge-request-failed");
  }
  let answer: unknown;
  try {
    answer = JSON.parse(stdout);
  } catch {
    throw new ForgeError("forge-response-invalid");
  }
  return object(object(object(answer).data).repository);
}

function stateOf(row: Record<string, unknown>): PullRequestState {
  if (row.state === "MERGED") {
    return "merged";
  }
  if (row.state === "CLOSED") {
    return "closed";
  }
  if (row.state !== "OPEN") {
    throw new ForgeError("forge-response-invalid");
  }
  if (row.isDraft === true) {
    return "draft";
  }
  return row.reviewDecision === "CHANGES_REQUESTED"
    ? "changes-requested"
    : row.reviewDecision === "APPROVED"
      ? "approved"
      : "waits-for-review";
}

/** The query of the newest pull requests of BRANCH into BASE, each with FIELDS. */
function branchQuery(branch: string, base: string, fields: string): string {
  const names = `headRefName: ${JSON.stringify(branch)}, baseRefName: ${JSON.stringify(base)}`;
  const order = "first: 20, orderBy: { field: CREATED_AT, direction: DESC }";
  return `pullRequests(${names}, ${order}) { nodes { ${fields} } }`;
}

function commitsOf(row: Record<string, unknown>): PullRequestCommit[] {
  const { nodes } = object(row.commits);
  if (!Array.isArray(nodes)) {
    throw new ForgeError("forge-response-invalid");
  }
  return nodes.map((node) => {
    const commit = object(object(node).commit);
    const authored = Date.parse(text(commit.authoredDate)) / 1000;
    if (!isSha(commit.oid) || Number.isNaN(authored) || typeof commit.message !== "string") {
      throw new ForgeError("forge-response-invalid");
    }
    return { authored, id: commit.oid, message: commit.message };
  });
}

/** The pull requests of CONNECTION from a branch of the repository itself into BASE, in its order. */
function pullRequests(connection: unknown, base: string) {
  const { nodes } = object(connection);
  if (!Array.isArray(nodes)) {
    throw new ForgeError("forge-response-invalid");
  }
  return nodes
    .map(object)
    .filter((row) => row.isCrossRepository === false && row.baseRefName === base)
    .map((row) => {
      const merged = row.mergeCommit === null ? null : object(row.mergeCommit).oid;
      if (!isSha(row.headRefOid) || (merged !== null && !isSha(merged))) {
        throw new ForgeError("forge-response-invalid");
      }
      const pull: PullRequest = {
        head: row.headRefOid,
        merged,
        number: number(row.number),
        state: stateOf(row),
      };
      return { pull, row };
    });
}

/**
 * The pull request into BASE of each of BRANCHES, in their order, from one request: the open one, else
 * the merged one, else the newest; null without one.
 */
export async function branchPullRequests(
  env: NodeJS.ProcessEnv,
  repository: string,
  base: string,
  branches: readonly string[],
): Promise<(PullRequest | null)[]> {
  const found = await repositoryQuery(
    env,
    repository,
    branches.map((branch, index) => `b${index}: ${branchQuery(branch, base, FIELDS)}`).join(" "),
  );
  return branches.map((_, index) => {
    const pulls = pullRequests(found[`b${index}`], base).map(({ pull }) => pull);
    return (
      pulls.find(({ state }) => state !== "merged" && state !== "closed") ??
      pulls.find(({ state }) => state === "merged") ??
      pulls[0] ??
      null
    );
  });
}

/** The merged pull requests of BRANCH into BASE, the newest first. */
export async function mergedPullRequests(
  env: NodeJS.ProcessEnv,
  repository: string,
  base: string,
  branch: string,
): Promise<MergedPullRequest[]> {
  const commits = "commits(last: 100) { nodes { commit { oid authoredDate message } } }";
  const query = `pulls: ${branchQuery(branch, base, `${FIELDS} ${commits}`)}`;
  const found = await repositoryQuery(env, repository, query);
  return pullRequests(found.pulls, base).flatMap(({ pull, row }) =>
    pull.state === "merged" ? [{ ...pull, commits: commitsOf(row) }] : [],
  );
}
