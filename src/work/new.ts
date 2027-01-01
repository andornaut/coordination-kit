// `work new`: write a new item's work file. The item exists once its file is on the project's
// default branch, where its status is the approval: `proposed` until someone approves it, or
// `approved` with the approval reference.
import { join } from "node:path";

import { readUserConfig } from "../core/configuration/userConfig.ts";
import { writeDurable } from "../core/files/durable.ts";
import { type GitRunner, refTip } from "../core/git.ts";
import { WORK_ID } from "../core/ids.ts";
import { isWithin, MAX_LABEL, MAX_TEXT } from "../core/limits.ts";
import { type PrivateText, privateText } from "../core/privateText.ts";
import { withStore } from "../store/context.ts";
import { secretShape } from "../store/secrets.ts";
import { ensure, ReasonedStoreError, reasonLine } from "../store/types.ts";
import { readWorkRecords, workText } from "../store/work-records/work.ts";
import { readWorkFiles } from "../workfiles/files.ts";
import { committedCovers, indexInvalid } from "./committed.ts";
import type { WorkContext } from "./context.ts";
import { errorText } from "./failure.ts";
import { itemWorkFiles, readWorkFile } from "./itemFiles.ts";
import { type Need, projectRequires } from "./needs.ts";
import { defaultBranchRef, type Project, projectCheckout, projectGitFailed } from "./projects.ts";
import { pullRequestRepository } from "./pullRequest.ts";
import { reviewerOf } from "./reviewer.ts";
import { ensureDirectory, workFile } from "./workFile.ts";
import { callerWorktree, listedWorktree, worktreeFor } from "./worktree.ts";

interface NewWork {
  readonly title: string;
  readonly scope: string;
  /** The owning address. */
  readonly owner: string;
  /** The approval reference, such as `user, 2026-12-18`; without it the file is `proposed`. */
  readonly approved?: string;
  /** Whether the item needs an approved plan before it is built, also when its project asks for none. */
  readonly plan: boolean;
  /** Whether the item needs a pull request, also when its project asks for none. */
  readonly pr: boolean;
  /** Whether the item needs a passing review, also when its project asks for none. */
  readonly review: boolean;
}

const PRIVATE_TEXT: Readonly<Record<PrivateText, string>> = {
  "home-path": "a home-directory path",
  "host-name": "this machine's host name",
  "session-uuid": "a UUID, such as a message or session ID",
};

/** Refuse text that `check` rejects in a work file, before it reaches the Git history. */
function publicText(hostname: string, option: string, value: string): void {
  const [kind] = privateText(hostname, value);
  if (kind !== undefined) {
    throw new ReasonedStoreError(
      "text-not-public",
      `${option} contains ${PRIVATE_TEXT[kind]}, and the work file is public; leave it out`,
    );
  }
}

/**
 * Refuse a scope that a work file cannot hold: its parsers start a section at each level-two heading,
 * also in a code block, and the sections of the kit are at that level. A line of text over one of
 * dashes or equals signs is such a heading too.
 */
function checkScope(scope: string): void {
  ensure(
    scope.trim() !== "" &&
      isWithin(scope, MAX_TEXT) &&
      !/[\r\0]/.test(scope) &&
      !/^ {0,3}#{1,2}(?:\s|$)/mu.test(scope) &&
      !/\S[^\n]*\n {0,3}(?:-+|=+)[ \t]*$/mu.test(scope),
    "scope-invalid",
  );
  ensure(secretShape(scope) === null, "text-secret");
}

/**
 * The number after the highest of the project's `known` IDs, with that ID's prefix, that is not one
 * of `others`. The first item takes its prefix from the project's short name.
 */
function nextId(short: string, known: Iterable<string>, others: ReadonlySet<string>): string {
  let highest = { number: 0, prefix: short.replaceAll(/^[^a-z]+|[^a-z0-9]/g, "") || "work" };
  for (const id of known) {
    const [prefix, digits] = id.split("-");
    if (WORK_ID.test(id) && Number(digits) > highest.number) {
      highest = { number: Number(digits), prefix: prefix! };
    }
  }
  let id: string;
  do {
    highest.number += 1;
    id = `${highest.prefix}-${String(highest.number).padStart(4, "0")}`;
  } while (others.has(id));
  return id;
}

/** The IDs of the work files that count, also of those whose branch Git cannot read. */
function itemIds({ git }: WorkContext, project: Project): string[] {
  const { files, unreadable } = itemWorkFiles(git, project);
  return [...files.keys(), ...unreadable];
}

/** The local branches that are named like an item. */
function itemBranches(git: GitRunner, checkout: string): string[] {
  return git(checkout, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"])
    .split("\n")
    .filter((name) => WORK_ID.test(name));
}

/**
 * Run WRITE in a new worktree on the item's new branch, made from the default branch. When it fails, both are
 * removed if nobody touched them, or else the refusal names what is left.
 */
function inNewWorktree<T>(
  git: GitRunner,
  project: Project,
  id: string,
  write: (top: string) => T,
): T {
  const checkout = projectCheckout(project);
  const path = join(checkout, ".worktrees", id);
  const start = refTip(git, checkout, defaultBranchRef(project)) ?? "";
  try {
    git(checkout, ["worktree", "add", "-q", "-b", id, path, defaultBranchRef(project)]);
  } catch (error) {
    throw projectGitFailed(error);
  }
  try {
    return write(path);
  } catch (error) {
    let left = `worktree .worktrees/${id} and branch ${id}`;
    try {
      // Git refuses both for a changed worktree and a moved branch.
      git(checkout, ["worktree", "remove", path]);
      left = `branch ${id}`;
      git(checkout, ["update-ref", "-d", `refs/heads/${id}`, start]);
    } catch {
      throw new ReasonedStoreError(
        "work-file-unwritten",
        reasonLine(`${errorText(error)}; remove ${left}, then retry`),
      );
    }
    throw error;
  }
}

/** Write CONTENT as the work file of item ID below the folder of its project, and return its path. */
function writeWorkFile(projectDir: string, id: string, content: string): string {
  let directory = projectDir;
  for (const part of ["docs", "work"]) {
    directory = join(directory, part);
    ensureDirectory(directory);
  }
  const path = join(directory, `${id}.md`);
  try {
    writeDurable(path, content, { exclusive: true, mode: 0o644 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new ReasonedStoreError("work-file-exists", "the worktree has a work file for the item");
    }
    throw error;
  }
  return path;
}

/**
 * `work new`: write `docs/work/<id>.md` under the project's path without committing it. Without an
 * `id`, it takes the next free one. An ID with a work file that `readWorkFile` finds, or one in the
 * worktree, is `work-file-exists`; one the store records
 * as work, the summaries on that branch cover or another project of the checkout has is
 * `work-exists`. Text that `check` rejects, such
 * as a UUID or `hostname`, is `text-not-public`. An item that needs a review is `config-invalid` when no
 * configuration names a harness for it. One that needs a pull request gets the branch and the worktree of its
 * ID, with the file there, and is refused without a GitHub remote. The file has the fields of what the item or
 * its project asks for.
 */
export async function workNew(
  hostname: string,
  context: WorkContext,
  { id: given, project }: { readonly project: Project; readonly id: string | undefined },
  input: NewWork,
) {
  workText(input.title, MAX_LABEL, "title-invalid");
  checkScope(input.scope);
  if (input.approved !== undefined) {
    workText(input.approved, MAX_LABEL, "approval-invalid");
    publicText(hostname, "--approved", input.approved);
  }
  const needed = (need: Need) => input[need] || projectRequires(context.layout, project.id, need);
  const review = needed("review");
  if (review) {
    reviewerOf(readUserConfig(), context.layout, project.id);
  }
  const pr = needed("pr");
  if (pr) {
    pullRequestRepository(context.git, project);
  }
  publicText(hostname, "--title", input.title);
  publicText(hostname, "--scope", input.scope);
  const existing = given === undefined ? null : readWorkFile(context.git, project, given);
  if (existing !== null) {
    throw new ReasonedStoreError(
      "work-file-exists",
      existing.branch === project.branch
        ? "the item has a work file on the default branch"
        : reasonLine(`the item has a work file on branch ${existing.branch}`),
    );
  }
  const covered = committedCovers(context.git, project);
  if (covered === null) {
    throw indexInvalid(`on ${project.branch}`);
  }
  if (given !== undefined && covered.has(given)) {
    throw new ReasonedStoreError("work-exists", "docs/summaries covers work with this ID");
  }
  const records = await withStore(context, (store) => [...readWorkRecords(store).values()], {
    existingOnly: true,
  });
  const recorded = ({ id }: Project) =>
    (records ?? []).filter(({ repository }) => repository === id).map((record) => record.id);
  if (given !== undefined && recorded(project).includes(given)) {
    throw new ReasonedStoreError("work-exists", "the store records work with this ID");
  }
  const checkout = projectCheckout(project);
  const top = worktreeFor(callerWorktree(context), checkout);
  const projectDir = join(top, project.within);
  // A new repository has no commit, so no work files on its default branch.
  const hasCommit = refTip(context.git, checkout, defaultBranchRef(project)) !== undefined;
  const written = (of: Project) =>
    [top, checkout].flatMap((root) => readWorkFiles(join(root, of.within)).map(({ stem }) => stem));
  if (given !== undefined && written(project).includes(given)) {
    throw new ReasonedStoreError("work-file-exists", "the worktree has a work file for the item");
  }
  const known = (of: Project) => [
    ...(hasCommit ? itemIds(context, of) : []),
    ...written(of),
    ...(committedCovers(context.git, of) ?? []),
    ...recorded(of),
  ];
  const own = known(project);
  // The branch and the worktree of an item have its ID alone, so no two projects of a checkout share one.
  const others = new Set(
    context.projects
      .filter((other) => other.id !== project.id && other.checkout === checkout)
      .flatMap(known),
  );
  if (given !== undefined && others.has(given)) {
    throw new ReasonedStoreError("work-exists", "another project of the checkout has this ID");
  }
  const { short } = context.layout.config.projects[project.id]!;
  // A branch can have an item whose work file is not committed yet.
  const branches = itemBranches(context.git, checkout);
  // Somebody can make the branch first, and write its work file there.
  const onIt = !pr && given !== undefined && listedWorktree(context.git, checkout, given) === top;
  if (given !== undefined && branches.includes(given) && !onIt) {
    throw new ReasonedStoreError("work-exists", reasonLine(`the checkout has a branch ${given}`));
  }
  const id = given ?? nextId(short, own, new Set([...others, ...branches]));
  const status = input.approved === undefined ? "proposed" : "approved";
  const content = workFile(project, { ...input, id, plan: needed("plan"), pr, review, status });
  const path = pr
    ? inNewWorktree(context.git, project, id, (worktree) =>
        writeWorkFile(join(worktree, project.within), id, content),
      )
    : writeWorkFile(projectDir, id, content);
  return {
    // The item exists once its work file is committed to this branch.
    branch: pr ? id : project.branch,
    id,
    next: `work take ${project.id}:${id}`,
    path,
    project: project.id,
    schema: 2,
    status,
  };
}
