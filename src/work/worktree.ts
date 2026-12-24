// The worktree of an app's checkout that a command writes work files in.
import { realpathSync } from "node:fs";

import { repositoryRoot } from "../core/git.ts";
import type { WorkContext } from "./context.ts";

/**
 * The Git worktree files are written in: the caller's, when it belongs to the app's checkout,
 * else the checkout itself.
 */
export function worktreeFor(context: WorkContext, checkout: string): string {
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
