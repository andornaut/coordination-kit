// `work new`: write a new item's work file. The item exists once its file is on the app's default
// branch, where its status is the approval: `proposed` until someone approves it, or `approved`
// with the approval reference.
import { join } from "node:path";

import { writeDurable } from "../core/files/durable.ts";
import { type PrivateText, privateText } from "../core/privateText.ts";
import { withStore } from "../store/context.ts";
import { ReasonedStoreError } from "../store/types.ts";
import { readWorkRecord, workText } from "../store/work-records/work.ts";
import { appCheckout, type ItemRef } from "./apps.ts";
import { committedCovers, indexInvalid, readMainWorkFile } from "./committed.ts";
import type { WorkContext } from "./context.ts";
import { ensureDirectory, workFile } from "./workFile.ts";
import { callerWorktree, worktreeFor } from "./worktree.ts";

interface NewWork {
  readonly title: string;
  readonly scope: string;
  /** The owning crew key. */
  readonly owner: string;
  readonly aiReview?: "required" | "off";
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
 * `work new`: write `docs/work/<id>.md` under the app's path without committing it. An ID with a
 * work file on the default branch or in the worktree is `work-file-exists`; one the store records
 * as work or the summaries on that branch cover is `work-exists`. Text that `check` rejects, such as
 * a UUID or `hostname`, is `text-not-public`.
 */
export async function workNew(
  hostname: string,
  context: WorkContext,
  item: ItemRef,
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
  if (readMainWorkFile(context.git, item.app, item.id) !== null) {
    throw new ReasonedStoreError(
      "work-file-exists",
      "the item has a work file on the default branch",
    );
  }
  const covered = committedCovers(context.git, item.app);
  if (covered === null) {
    throw indexInvalid(`on ${item.app.branch}`);
  }
  if (covered.has(item.id)) {
    throw new ReasonedStoreError("work-exists", "docs/summaries covers work with this ID");
  }
  await withStore(
    context,
    (store) => {
      if (readWorkRecord(store, { id: item.id, repository: item.app.id }) !== null) {
        throw new ReasonedStoreError("work-exists", "the store records work with this ID");
      }
    },
    { existingOnly: true },
  );
  const status = input.approved === undefined ? "proposed" : "approved";
  const content = workFile(item.app, { ...input, id: item.id, status });
  const appDir = join(worktreeFor(callerWorktree(context), appCheckout(item.app)), item.app.within);
  let directory = appDir;
  for (const part of ["docs", "work"]) {
    directory = join(directory, part);
    ensureDirectory(directory);
  }
  const path = join(directory, `${item.id}.md`);
  try {
    writeDurable(path, content, { exclusive: true, mode: 0o644 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new ReasonedStoreError("work-file-exists", "the worktree has a work file for the item");
    }
    throw error;
  }
  return {
    app: item.app.id,
    id: item.id,
    // The item exists once its work file is committed to the default branch.
    next: `work take ${item.app.id}:${item.id}`,
    path,
    schema: 1,
    status,
  };
}
