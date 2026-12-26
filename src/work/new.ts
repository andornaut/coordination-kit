// `work new`: write a new item's work file. The item exists once its file is on the project's
// default branch, where its status is the approval: `proposed` until someone approves it, or
// `approved` with the approval reference.
import { join } from "node:path";

import { writeDurable } from "../core/files/durable.ts";
import { refTip } from "../core/git.ts";
import { WORK_ID } from "../core/ids.ts";
import { type PrivateText, privateText } from "../core/privateText.ts";
import { withStore } from "../store/context.ts";
import { ReasonedStoreError } from "../store/types.ts";
import { readWorkRecords, workText } from "../store/work-records/work.ts";
import { readWorkFiles } from "../workfiles/files.ts";
import {
  committedCovers,
  committedWorkFiles,
  indexInvalid,
  readMainWorkFile,
} from "./committed.ts";
import type { WorkContext } from "./context.ts";
import { defaultBranchRef, type Project, projectCheckout } from "./projects.ts";
import { ensureDirectory, workFile } from "./workFile.ts";
import { callerWorktree, worktreeFor } from "./worktree.ts";

interface NewWork {
  readonly title: string;
  readonly scope: string;
  /** The owning address. */
  readonly owner: string;
  /** The approval reference, such as `user, 2026-12-18`; without it the file is `proposed`. */
  readonly approved?: string;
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
 * The number after the highest of the project's `known` IDs, with that ID's prefix. The first item
 * takes its prefix from the project's short name.
 */
function nextId(short: string, known: Iterable<string>): string {
  let highest = { number: 0, prefix: short.replaceAll(/^[^a-z]+|[^a-z0-9]/g, "") || "work" };
  for (const id of known) {
    const [prefix, digits] = id.split("-");
    if (WORK_ID.test(id) && Number(digits) > highest.number) {
      highest = { number: Number(digits), prefix: prefix! };
    }
  }
  return `${highest.prefix}-${String(highest.number + 1).padStart(4, "0")}`;
}

/**
 * `work new`: write `docs/work/<id>.md` under the project's path without committing it. Without an
 * `id`, it takes the next free one. An ID with
 * a work file on the default branch or in the worktree is `work-file-exists`; one the store records
 * as work or the summaries on that branch cover is `work-exists`. Text that `check` rejects, such
 * as a UUID or `hostname`, is `text-not-public`.
 */
export async function workNew(
  hostname: string,
  context: WorkContext,
  { id: given, project }: { readonly project: Project; readonly id: string | undefined },
  input: NewWork,
) {
  workText(input.title, "title-invalid");
  workText(input.scope, "scope-invalid");
  if (input.approved !== undefined) {
    workText(input.approved, "approval-invalid");
    publicText(hostname, "--approved", input.approved);
  }
  publicText(hostname, "--title", input.title);
  publicText(hostname, "--scope", input.scope);
  if (given !== undefined && readMainWorkFile(context.git, project, given) !== null) {
    throw new ReasonedStoreError(
      "work-file-exists",
      "the item has a work file on the default branch",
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
  const recorded = (records ?? [])
    .filter(({ repository }) => repository === project.id)
    .map((record) => record.id);
  if (given !== undefined && recorded.includes(given)) {
    throw new ReasonedStoreError("work-exists", "the store records work with this ID");
  }
  const checkout = projectCheckout(project);
  // A new repository has no commit, so no work files on its default branch.
  const committed =
    refTip(context.git, checkout, defaultBranchRef(project)) === undefined
      ? []
      : committedWorkFiles(context.git, project).keys();
  const projectDir = join(worktreeFor(callerWorktree(context), checkout), project.within);
  const local = [projectDir, join(checkout, project.within)].flatMap((root) => readWorkFiles(root));
  const id =
    given ??
    nextId(context.layout.config.projects[project.id]!.short, [
      ...committed,
      ...local.map(({ stem }) => stem),
      ...covered,
      ...recorded,
    ]);
  const status = input.approved === undefined ? "proposed" : "approved";
  const content = workFile(project, { ...input, id, status });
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
  return {
    id,
    // The item exists once its work file is committed to the default branch.
    next: `work take ${project.id}:${id}`,
    path,
    project: project.id,
    schema: 2,
    status,
  };
}
