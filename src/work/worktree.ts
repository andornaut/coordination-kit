// The worktree of an app's checkout whose work files and summaries a command reads or writes.
import { realpathSync } from "node:fs";

import { repositoryRoot } from "../core/git.ts";
import type { WorkContext } from "./context.ts";

/** The caller's Git worktree when it belongs to the app's checkout, else the checkout itself. */
export function worktreeFor(context: WorkContext, checkout: string): string {
  try {
    const top = realpathSync(context.git(context.cwd, ["rev-parse", "--show-toplevel"]).trim());
    if (realpathSync(repositoryRoot(context.git, context.cwd)) === checkout) {
      return top;
    }
  } catch {
    // Outside any Git worktree: use the app's checkout.
  }
  return checkout;
}
