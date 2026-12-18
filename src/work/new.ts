// `work new`: write a new item's work file and its work index row. The item exists once its file
// is on the app's default branch, where its status is the approval: `proposed` until someone
// approves it, or `approved` with the approval reference.
import { realpathSync } from "node:fs";
import { join } from "node:path";

import { writeDurable } from "../core/files/durable.ts";
import { repositoryRoot } from "../core/git.ts";
import { WORK_ID } from "../core/ids.ts";
import { withStore } from "../store/context.ts";
import { ensure, ReasonedStoreError } from "../store/types.ts";
import { readWorkRecord, workText } from "../store/work-records/work.ts";
import { aiReviewOverride } from "./aiReview.ts";
import { appCheckout, type ItemRef } from "./apps.ts";
import type { WorkContext } from "./context.ts";
import { readMainWorkFile } from "./live.ts";
import { hasCandidate, storedProposal } from "./proposals.ts";
import { addIndexRow, designArea, ensureDirectory, workFile } from "./workFile.ts";

export interface NewWork {
  readonly title: string;
  readonly scope: string;
  /** The owning role key. */
  readonly owner: string;
  readonly design?: string;
  readonly aiReview?: string;
  /** The approval reference, such as `user, 2026-12-18`; without it the file is `proposed`. */
  readonly approved?: string;
}

/**
 * The Git worktree the file is written in: the caller's, when it belongs to the app's checkout,
 * else the checkout itself.
 */
function worktreeFor(context: WorkContext, checkout: string): string {
  try {
    const top = realpathSync(context.git(context.cwd, ["rev-parse", "--show-toplevel"]).trim());
    if (realpathSync(repositoryRoot(context.git, context.cwd)) === checkout) {
      return top;
    }
  } catch {
    // Outside any Git worktree: write in the app's checkout.
  }
  return checkout;
}

/**
 * `work new`: write `docs/work/<id>.md` under the app's path and add its row to the design area's
 * work index, without committing either. An ID with a work file on the default branch or in the
 * worktree is `work-file-exists`; one the store records as work, or as a proposal with a recorded
 * candidate, is `work-exists`.
 */
export async function workNew(context: WorkContext, item: ItemRef, input: NewWork) {
  ensure(WORK_ID.test(item.id), "invalid-work-id");
  workText(input.title, "invalid-title");
  workText(input.scope, "invalid-scope");
  if (input.approved !== undefined) {
    workText(input.approved, "invalid-approval");
  }
  const aiReview = aiReviewOverride(input.aiReview);
  const design = designArea(input.owner, input.design);
  if (readMainWorkFile(context.git, item.app, item.id) !== null) {
    throw new ReasonedStoreError(
      "work-file-exists",
      "the item has a work file on the default branch",
    );
  }
  await withStore(
    context,
    (store) => {
      // A proposal without a candidate is rewritten as a work file: once on main, the file replaces it.
      const proposal = storedProposal(context, store, item);
      if (proposal !== null && hasCandidate(proposal)) {
        throw new ReasonedStoreError(
          "work-exists",
          "the store records a proposal with a candidate: finish it with Coordination Kit 20.5.0",
        );
      }
      if (readWorkRecord(store, { id: item.id, repository: item.app.id }) !== null) {
        throw new ReasonedStoreError("work-exists", "the store records work with this ID");
      }
    },
    { createMissing: false },
  );
  const content = workFile(
    item.app,
    {
      ...(aiReview === undefined ? {} : { aiReview }),
      ...(input.approved === undefined ? {} : { approved: input.approved }),
      id: item.id,
      owner: input.owner,
      scope: input.scope,
      status: input.approved === undefined ? "proposed" : "approved",
      title: input.title,
    },
    design,
  );
  const appDir = join(worktreeFor(context, appCheckout(item.app)), item.app.within);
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
  const index = join(appDir, addIndexRow(appDir, design, { id: item.id, title: input.title }));
  return {
    app: item.app.id,
    id: item.id,
    index,
    path,
    schema: 1,
    status: input.approved === undefined ? "proposed" : "approved",
  };
}
